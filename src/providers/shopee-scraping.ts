import { clampLimit } from "../http.js";
import { buildMarketplaceSearchTerms, listMarketplaceSearchAttempts } from "../search-terms.js";
import { withProxyRotationOnBlock, type ScrapeProxyHooks } from "../scrape-proxy-retry.js";
import { abortableDelay, throwIfAborted } from "../abort.js";
import type {
  EmptySearchDetail,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "../types.js";

export type ShopeeScrapingErrorCode = "scrape_failed" | "blocked" | "circuit_open" | "empty_results";

export class ShopeeScrapingSearchError extends Error {
  readonly code: ShopeeScrapingErrorCode;

  constructor(code: ShopeeScrapingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "ShopeeScrapingSearchError";
    this.code = code;
  }
}

export type ShopeeScrapingProviderConfig = ScrapeProxyHooks & {
  /**
   * Collect a search page body (Playwright). Prefer intercepting
   * `/api/v4/search/search_items` and returning that JSON; HTML is accepted as a
   * fallback when the XHR never fires (captcha / empty SPA).
   */
  pageCollector: (url: URL, headers: Record<string, string>, control?: { signal?: AbortSignal }) => Promise<string>;
  /** Shopee host override. Defaults to `https://shopee.com.br`. */
  baseUrl?: string;
  userAgent?: string;
  minDelayMs?: number;
  maxDelayMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
};

/** Anti-crawler / bot-check codes commonly returned by search_items. */
const SHOPEE_BLOCK_ERROR_CODES = new Set([90309999, 90309979, 90200000]);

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

const IMAGE_CDN = "https://down-br.img.susercontent.com/file";

/**
 * Detect Shopee bot-check / captcha pages before parsing search results.
 */
export function detectShopeeBlock(html: string): string | null {
  if (html.trim().length < 200) return "empty_or_short_page";
  const match = BLOCK_PATTERNS.find((pattern) => pattern.test(html));
  return match ? `block_page:${match.source}` : null;
}

export function buildShopeeSearchQuery(input: ProductSearchInput): string {
  return buildMarketplaceSearchTerms(input).primary;
}

/**
 * Parse a `/api/v4/search/search_items` JSON body into priced offers.
 *
 * Returns `null` when the body is not JSON (e.g. HTML captcha shell).
 * Throws `ShopeeScrapingSearchError("blocked")` for anti-crawler error codes.
 */
export function parseShopeeSearchItemsJson(
  body: string,
  searchUrl: URL,
  limit: number,
): ProductOfferCandidate[] | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const root = parsed as Record<string, unknown>;
  const errorCode = typeof root.error === "number" ? root.error : null;
  if (errorCode != null && errorCode !== 0) {
    if (SHOPEE_BLOCK_ERROR_CODES.has(errorCode)) {
      throw new ShopeeScrapingSearchError(
        "blocked",
        `search_items_error:${errorCode}${root.error_msg ? `:${String(root.error_msg)}` : ""}`,
      );
    }
    throw new ShopeeScrapingSearchError(
      "scrape_failed",
      `search_items_error:${errorCode}${root.error_msg ? `:${String(root.error_msg)}` : ""}`,
    );
  }

  const items = Array.isArray(root.items) ? root.items : [];
  const offers: ProductOfferCandidate[] = [];
  const seen = new Set<string>();

  for (const entry of items) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const basic =
      row.item_basic && typeof row.item_basic === "object"
        ? (row.item_basic as Record<string, unknown>)
        : row;

    const itemId = basic.itemid ?? basic.item_id ?? basic.itemId;
    const shopId = basic.shopid ?? basic.shop_id ?? basic.shopId;
    const name = basic.name ?? basic.title;
    if (
      (typeof itemId !== "number" && typeof itemId !== "string") ||
      (typeof shopId !== "number" && typeof shopId !== "string") ||
      typeof name !== "string" ||
      !name.trim()
    ) {
      continue;
    }

    const externalId = `${shopId}.${itemId}`;
    if (seen.has(externalId)) continue;

    const price = normalizeShopeeApiPrice(
      basic.price ?? basic.price_min ?? basic.priceMin,
    );
    if (price == null) continue;

    const image =
      typeof basic.image === "string"
        ? basic.image.startsWith("http")
          ? basic.image
          : `${IMAGE_CDN}/${basic.image}`
        : undefined;
    const soldRaw = basic.historical_sold ?? basic.sold ?? basic.sold_count;
    const soldQuantity = typeof soldRaw === "number" && Number.isFinite(soldRaw) ? soldRaw : undefined;
    const sellerName =
      typeof basic.shop_name === "string"
        ? basic.shop_name
        : typeof basic.seller_name === "string"
          ? basic.seller_name
          : undefined;

    seen.add(externalId);
    offers.push({
      source: "shopee",
      externalId,
      title: name.trim().slice(0, 500),
      price,
      currency: "BRL",
      url: `https://shopee.com.br/product/${shopId}/${itemId}`,
      imageUrl: image,
      sellerName,
      soldQuantity,
      raw: {
        shopId,
        itemId,
        scraped: true,
        searchItems: true,
        sponsored: row.adsid != null,
        searchUrl: searchUrl.toString(),
      },
    });

    if (offers.length >= limit) break;
  }

  return offers;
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

/**
 * Prefer intercepted search_items JSON; fall back to HTML card parsing.
 */
export function parseShopeeSearchBody(
  body: string,
  searchUrl: URL,
  limit: number,
): ProductOfferCandidate[] {
  const fromJson = parseShopeeSearchItemsJson(body, searchUrl, limit);
  if (fromJson != null) return fromJson;
  return parseShopeeSearchHtml(body, searchUrl, limit);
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
        imageUrl: typeof record.image === "string" ? `${IMAGE_CDN}/${record.image}` : undefined,
        soldQuantity: typeof record.sold === "number" ? record.sold : undefined,
        raw: { shopId, itemId, scraped: true, nextData: true, searchUrl: searchUrl.toString() },
      });
    }
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") walkJsonForItems(value, searchUrl, out, depth + 1);
  }
}

/** Convert Shopee API price (often ×100_000 subunits) into BRL. */
export function normalizeShopeeApiPrice(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    // search_items stores BRL as integer micros (1 BRL = 100_000).
    return value >= 10_000 ? value / 100_000 : value;
  }
  if (typeof value === "string") return normalizeShopeePrice(value);
  return undefined;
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
 * Shopee browser scraping provider — marketplace-wide search via Playwright
 * interception of `/api/v4/search/search_items` (Open Platform is shop-scoped).
 */
export class ShopeeScrapingProvider implements ProductSearchProvider {
  readonly source = "shopee" as const;
  /** Drives Chromium — the caller serializes these per site. */
  readonly usesBrowser = true;

  private readonly baseUrl: string;
  private readonly userAgent: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: ShopeeScrapingProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://shopee.com.br";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  }

  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    throwIfAborted(control.signal);
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 3_600_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new ShopeeScrapingSearchError("circuit_open", "Shopee scraper circuit is cooling down after repeated blocks");
    }
    if (this.circuitOpenedAt != null) {
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
    }

    const attempts = listMarketplaceSearchAttempts(input);
    const limit = clampLimit(input.limit);

    // Accumulate across query variants: a later attempt failing must never discard
    // what an earlier one already found.
    const collected: ProductOfferCandidate[] = [];
    let lastQuery = attempts[0] ?? "";
    let lastError: unknown;

    for (const query of attempts) {
      lastQuery = query;
      try {
        const offers = await this.collect(query, limit, threshold, control);
        if (offers.length > 0) {
          control.onOffers?.(offers);
          collected.push(...offers);
          break;
        }
      } catch (error) {
        // Keep partial results on cancellation; only a total miss surfaces the error.
        if (control.signal?.aborted) {
          if (collected.length > 0) break;
          throw error;
        }
        lastError = error;
      }
    }

    if (collected.length === 0) {
      if (lastError) throw lastError;
      // The page loaded and nothing matched — a query defect, not a scrape failure.
      control.onEmpty?.({
        source: this.source,
        reason: "no_results_on_page",
        query: lastQuery,
        attempts,
        url: this.buildSearchUrl(lastQuery).toString(),
      });
    }

    return collected;
  }

  private async collect(
    query: string,
    limit: number,
    threshold: number,
    control: ProductSearchControl,
  ): Promise<ProductOfferCandidate[]> {
    const url = this.buildSearchUrl(query);

    return withProxyRotationOnBlock(this.config, async () => {
      let body: string;
      try {
        const minDelay = Math.max(0, this.config.minDelayMs ?? 5_000);
        const maxDelay = Math.max(minDelay, this.config.maxDelayMs ?? 15_000);
        await abortableDelay(minDelay + Math.random() * (maxDelay - minDelay), control.signal);

        body = await this.config.pageCollector(url, {
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
          "accept-language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
          "accept-encoding": "gzip, deflate, br",
          referer: "https://shopee.com.br/",
          "user-agent": this.userAgent,
        }, control);

        // HTML captcha shell (XHR never fired). JSON anti-bot errors are thrown by the parser.
        if (!body.trim().startsWith("{") && !body.trim().startsWith("[")) {
          const blocked = detectShopeeBlock(body);
          if (blocked) {
            throw new ShopeeScrapingSearchError("blocked", blocked);
          }
        }

        const offers = parseShopeeSearchBody(body, url, limit);
        this.consecutiveFailures = 0;
        return offers;
      } catch (error) {
        if (error instanceof ShopeeScrapingSearchError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new ShopeeScrapingSearchError("scrape_failed", message);
      }
    }, control).catch((error) => {
      if (error instanceof ShopeeScrapingSearchError && error.code === "blocked") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
      }
      throw error;
    });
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
