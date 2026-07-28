import { clampLimit } from "../http.js";
import type { ProductOfferCandidate, ProductSearchInput, ProductSearchProvider } from "../types.js";

export type ShopeeScrapingErrorCode = "scrape_failed" | "blocked" | "circuit_open" | "empty_results";

export class ShopeeScrapingSearchError extends Error {
  readonly code: ShopeeScrapingErrorCode;

  constructor(code: ShopeeScrapingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ShopeeScrapingSearchError";
    this.code = code;
  }
}

export type ShopeeScrapingProviderConfig = {
  /** Collect rendered HTML for a search URL (Playwright — Shopee is JS-heavy). */
  pageCollector: (url: URL, headers: Record<string, string>) => Promise<string>;
  /** Shopee host override. Defaults to `https://shopee.com.br`. */
  baseUrl?: string;
  userAgent?: string;
  minDelayMs?: number;
  maxDelayMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
};

const BLOCK_PATTERNS = [
  /captcha/i,
  /verify you are human/i,
  /unusual traffic/i,
  /access denied/i,
  /please wait/i,
  /security check/i,
];

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Detect Shopee bot-check / captcha pages before parsing search results.
 */
export function detectShopeeBlock(html: string): string | null {
  if (html.trim().length < 200) return "empty_or_short_page";
  const match = BLOCK_PATTERNS.find((pattern) => pattern.test(html));
  return match ? `block_page:${match.source}` : null;
}

export function buildShopeeSearchQuery(input: ProductSearchInput): string {
  const query = [input.ean, input.gtin, input.brand, input.mpn, input.title]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ")
    .trim();

  if (!query) {
    throw new Error("Shopee scrape search requires at least title, ean, gtin, brand, or mpn");
  }

  return query;
}

/**
 * Parse rendered Shopee search HTML into priced offer candidates.
 *
 * Prefer product card anchors (`/-i.` / `/product/`), then fall back to
 * embedded `__NEXT_DATA__` / JSON item payloads when present.
 */
export function parseShopeeSearchHtml(
  html: string,
  searchUrl: URL,
  limit: number,
): ProductOfferCandidate[] {
  const fromCards = parseShopeeCards(html, searchUrl);
  if (fromCards.length > 0) return fromCards.slice(0, limit);
  return parseShopeeEmbeddedJson(html, searchUrl).slice(0, limit);
}

function parseShopeeCards(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const seen = new Set<string>();

  // Typical product link: /nome-do-produto-i.SHOPID.ITEMID
  const linkPattern =
    /<a[^>]*href=["']([^"']*-i\.(\d+)\.(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = linkPattern.exec(html)) !== null) {
    const href = match[1] ?? "";
    const shopId = match[2] ?? "";
    const itemId = match[3] ?? "";
    const cardHtml = match[4] ?? "";
    const externalId = `${shopId}.${itemId}`;
    if (!itemId || seen.has(externalId)) continue;

    const title =
      extractText(cardHtml, /(?:data-sqe=["']name["'][^>]*>|class=["'][^"']*line-clamp[^"']*["'][^>]*>)([\s\S]*?)(?:<\/div>|<\/span>|<\/a>)/i) ??
      extractText(cardHtml, /title=["']([^"']+)["']/i) ??
      stripHtml(cardHtml).slice(0, 200);
    if (!title || title.length < 3) continue;

    const priceText =
      extractText(cardHtml, /R\$\s*[\d.,]+/) ??
      extractText(cardHtml, /(?:class=["'][^"']*price[^"']*["'][^>]*>)([\s\S]*?)(?:<\/)/i);
    const price = normalizeShopeePrice(priceText);
    if (price == null) continue;

    const imageUrl = extractHref(cardHtml, /<img[^>]*(?:src|data-src)=["']([^"']+)["']/i);
    const soldText = extractText(cardHtml, /(\d[\d.,]*\s*(?:vendid[oa]s?|sold))/i);
    const soldQuantity = soldText ? Number(soldText.replace(/[^\d]/g, "")) : undefined;

    seen.add(externalId);
    offers.push({
      source: "shopee",
      externalId,
      title: stripHtml(title).slice(0, 500),
      price,
      currency: "BRL",
      url: absolutize(href, searchUrl),
      imageUrl: imageUrl ?? undefined,
      soldQuantity: Number.isFinite(soldQuantity) ? soldQuantity : undefined,
      raw: { shopId, itemId, scraped: true, searchUrl: searchUrl.toString() },
    });
  }

  return offers;
}

function parseShopeeEmbeddedJson(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const nextData = /<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (nextData?.[1]) {
    try {
      const data = JSON.parse(nextData[1]) as unknown;
      walkJsonForItems(data, searchUrl, offers);
    } catch {
      // ignore malformed next data
    }
  }

  // Fallback: look for item_basic blobs in any script
  const itemBasicPattern = /"itemid"\s*:\s*(\d+)[\s\S]{0,800}?"shopid"\s*:\s*(\d+)[\s\S]{0,800}?"name"\s*:\s*"((?:\\.|[^"\\])*)"[\s\S]{0,800}?"price"\s*:\s*(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = itemBasicPattern.exec(html)) !== null) {
    const itemId = match[1]!;
    const shopId = match[2]!;
    const name = decodeJsonString(match[3] ?? "");
    const priceRaw = Number(match[4]);
    // Shopee often stores price in 1e5 subunits
    const price = priceRaw > 10_000 ? priceRaw / 100_000 : priceRaw;
    if (!name || !(price > 0)) continue;
    offers.push({
      source: "shopee",
      externalId: `${shopId}.${itemId}`,
      title: name,
      price,
      currency: "BRL",
      url: `https://shopee.com.br/product/${shopId}/${itemId}`,
      raw: { shopId, itemId, scraped: true, embedded: true, searchUrl: searchUrl.toString() },
    });
  }

  return dedupeById(offers);
}

function walkJsonForItems(
  node: unknown,
  searchUrl: URL,
  out: ProductOfferCandidate[],
  depth = 0,
): void {
  if (depth > 12 || node == null) return;
  if (Array.isArray(node)) {
    for (const child of node) walkJsonForItems(child, searchUrl, out, depth + 1);
    return;
  }
  if (typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const itemId = record.itemid ?? record.item_id ?? record.itemId;
  const shopId = record.shopid ?? record.shop_id ?? record.shopId;
  const name = record.name ?? record.title;
  const priceRaw = record.price ?? record.price_min ?? record.priceMin;
  if (
    (typeof itemId === "number" || typeof itemId === "string") &&
    (typeof shopId === "number" || typeof shopId === "string") &&
    typeof name === "string"
  ) {
    const price = normalizeShopeePrice(
      typeof priceRaw === "number"
        ? priceRaw > 10_000
          ? priceRaw / 100_000
          : priceRaw
        : typeof priceRaw === "string"
          ? priceRaw
          : undefined,
    );
    if (price != null) {
      out.push({
        source: "shopee",
        externalId: `${shopId}.${itemId}`,
        title: name,
        price,
        currency: "BRL",
        url: `https://shopee.com.br/product/${shopId}/${itemId}`,
        imageUrl: typeof record.image === "string" ? `https://cf.shopee.com.br/file/${record.image}` : undefined,
        soldQuantity: typeof record.sold === "number" ? record.sold : undefined,
        raw: { shopId, itemId, scraped: true, nextData: true, searchUrl: searchUrl.toString() },
      });
    }
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") walkJsonForItems(value, searchUrl, out, depth + 1);
  }
}

export function normalizeShopeePrice(value: number | string | null | undefined): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;

  const cleaned = value
    .replace(/[^\d,.-]/g, "")
    .replace(/\.(?=\d{3}(?:\D|$))/g, "")
    .replace(",", ".");
  if (!cleaned) return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Shopee browser scraping provider — fallback when Open Platform OAuth is unavailable.
 */
export class ShopeeScrapingProvider implements ProductSearchProvider {
  readonly source = "shopee" as const;

  private readonly baseUrl: string;
  private readonly userAgent: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: ShopeeScrapingProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://shopee.com.br";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  }

  async search(input: ProductSearchInput): Promise<ProductOfferCandidate[]> {
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 3_600_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new ShopeeScrapingSearchError("circuit_open", "Shopee scraper circuit is cooling down after repeated blocks");
    }
    if (this.circuitOpenedAt != null) {
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
    }

    const query = buildShopeeSearchQuery(input);
    const limit = clampLimit(input.limit);
    const url = this.buildSearchUrl(query);

    let html: string;
    try {
      const minDelay = Math.max(0, this.config.minDelayMs ?? 5_000);
      const maxDelay = Math.max(minDelay, this.config.maxDelayMs ?? 15_000);
      await new Promise((resolve) => setTimeout(resolve, minDelay + Math.random() * (maxDelay - minDelay)));

      html = await this.config.pageCollector(url, {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "accept-language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "accept-encoding": "gzip, deflate, br",
        referer: "https://www.google.com/",
        "user-agent": this.userAgent,
      });

      const blocked = detectShopeeBlock(html);
      if (blocked) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
        throw new ShopeeScrapingSearchError("blocked", blocked);
      }
      this.consecutiveFailures = 0;
    } catch (error) {
      if (error instanceof ShopeeScrapingSearchError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new ShopeeScrapingSearchError("scrape_failed", message);
    }

    const offers = parseShopeeSearchHtml(html, url, limit);
    if (offers.length === 0) {
      throw new ShopeeScrapingSearchError("empty_results", "No priced Shopee offers found in search HTML");
    }
    return offers;
  }

  private buildSearchUrl(query: string): URL {
    const url = new URL("/search", this.baseUrl);
    url.searchParams.set("keyword", query);
    return url;
  }
}

function extractText(html: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(html);
  if (!match) return undefined;
  const value = stripHtml(match[1] ?? match[0] ?? "").trim();
  return value || undefined;
}

function extractHref(html: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(html);
  return match?.[1]?.trim() || undefined;
}

function absolutize(href: string, base: URL): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

function stripHtml(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value;
  }
}

function dedupeById(offers: ProductOfferCandidate[]): ProductOfferCandidate[] {
  const seen = new Set<string>();
  return offers.filter((offer) => {
    if (seen.has(offer.externalId)) return false;
    seen.add(offer.externalId);
    return true;
  });
}
