import crypto from "node:crypto";
import { clampLimit } from "../http.js";
import type { ProductOfferCandidate, ProductSearchInput, ProductSearchProvider } from "../types.js";

export type AmazonScrapingErrorCode = "scrape_failed" | "blocked" | "circuit_open" | "empty_results";

export class AmazonScrapingSearchError extends Error {
  readonly code: AmazonScrapingErrorCode;

  constructor(code: AmazonScrapingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AmazonScrapingSearchError";
    this.code = code;
  }
}

export type AmazonScrapingProviderConfig = {
  /** Collect rendered HTML for a search URL (Playwright). */
  pageCollector: (url: URL, headers: Record<string, string>) => Promise<string>;
  /** Amazon host override. Defaults to `https://www.amazon.com.br`. */
  baseUrl?: string;
  /** User agent header for the scraping request. */
  userAgent?: string;
  minDelayMs?: number;
  maxDelayMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
};

const BLOCK_PATTERNS = [
  /enter the characters you see below/i,
  /sorry, we just need to make sure you're not a robot/i,
  /api-services-support@amazon\.com/i,
  /captcha/i,
  /robot check/i,
  /validateCaptcha/i,
];

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Detect Amazon bot-check / captcha pages before parsing search results.
 */
export function detectAmazonBlock(html: string): string | null {
  if (html.trim().length < 200) return "empty_or_short_page";
  const match = BLOCK_PATTERNS.find((pattern) => pattern.test(html));
  return match ? `block_page:${match.source}` : null;
}

export function buildAmazonSearchQuery(input: ProductSearchInput): string {
  const query = [input.ean, input.gtin, input.brand, input.mpn, input.title]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ")
    .trim();

  if (!query) {
    throw new Error("Amazon scrape search requires at least title, ean, gtin, brand, or mpn");
  }

  return query;
}

/**
 * Parse Amazon search-result HTML into offer candidates with prices.
 *
 * Primary path: `data-component-type="s-search-result"` cards.
 * Fallback: JSON-LD Product / Offer blocks.
 */
export function parseAmazonSearchHtml(
  html: string,
  searchUrl: URL,
  limit: number,
): ProductOfferCandidate[] {
  const fromCards = parseAmazonSearchCards(html, searchUrl).slice(0, limit);
  if (fromCards.length > 0) return fromCards;
  return parseAmazonJsonLdOffers(html, searchUrl).slice(0, limit);
}

function parseAmazonSearchCards(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const cardPattern =
    /<div[^>]*\bdata-component-type=["']s-search-result["'][^>]*\bdata-asin=["']([^"']+)["'][^>]*>([\s\S]*?)(?=<div[^>]*\bdata-component-type=["']s-search-result["']|$)/gi;
  let match: RegExpExecArray | null;

  while ((match = cardPattern.exec(html)) !== null) {
    const asin = (match[1] ?? "").trim();
    const cardHtml = match[2] ?? "";
    if (!asin || asin === "0") continue;

    const title =
      extractAttr(cardHtml, /<h2[^>]*>[\s\S]*?<a[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i) ??
      extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-text-normal[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    if (!title) continue;

    const priceText =
      extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-offscreen[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) ??
      extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-price-whole[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const price = normalizeAmazonPrice(priceText);
    if (price == null) continue;

    const href =
      extractHref(cardHtml, /<a[^>]*class=["'][^"']*a-link-normal[^"']*["'][^>]*href=["']([^"']+)["']/i) ??
      extractHref(cardHtml, /href=["'](\/dp\/[^"']+)["']/i);
    const url = href ? absolutize(href, searchUrl) : `https://www.amazon.com.br/dp/${asin}`;
    const imageUrl = extractHref(cardHtml, /<img[^>]*\bsrc=["']([^"']+)["']/i);

    offers.push({
      source: "amazon",
      externalId: asin,
      title: stripHtml(title),
      price,
      currency: "BRL",
      url,
      imageUrl: imageUrl ?? undefined,
      raw: { asin, scraped: true, searchUrl: searchUrl.toString() },
    });
  }

  return offers;
}

function parseAmazonJsonLdOffers(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const scriptPattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  while ((match = scriptPattern.exec(html)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const nodes = Array.isArray(parsed) ? parsed : [parsed];
    for (const node of nodes) {
      const mapped = mapJsonLdNode(node, searchUrl);
      if (mapped) offers.push(mapped);
    }
  }

  return offers;
}

function mapJsonLdNode(node: unknown, searchUrl: URL): ProductOfferCandidate | null {
  if (!node || typeof node !== "object") return null;
  const record = node as Record<string, unknown>;
  const type = String(record["@type"] ?? "");
  if (!/product/i.test(type)) return null;

  const title = typeof record.name === "string" ? record.name.trim() : "";
  if (!title) return null;

  const offersField = record.offers;
  const offerObj = Array.isArray(offersField) ? offersField[0] : offersField;
  const price =
    offerObj && typeof offerObj === "object"
      ? normalizeAmazonPrice((offerObj as Record<string, unknown>).price as string | number | undefined)
      : undefined;
  if (price == null) return null;

  const url =
    typeof record.url === "string"
      ? absolutize(record.url, searchUrl)
      : typeof record["@id"] === "string"
        ? absolutize(record["@id"], searchUrl)
        : undefined;
  const image =
    typeof record.image === "string"
      ? record.image
      : Array.isArray(record.image) && typeof record.image[0] === "string"
        ? record.image[0]
        : undefined;
  const asinMatch = url ? /\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i.exec(url) : null;
  const externalId =
    asinMatch?.[1] ??
    createExternalId([url, title, String(price)].join("|"));

  return {
    source: "amazon",
    externalId,
    title,
    price,
    currency: "BRL",
    url,
    imageUrl: image,
    raw: { jsonLd: record, scraped: true, searchUrl: searchUrl.toString() },
  };
}

export function normalizeAmazonPrice(value: number | string | null | undefined): number | undefined {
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
 * Amazon browser scraping provider — returns priced offers from amazon.com.br search HTML.
 */
export class AmazonScrapingProvider implements ProductSearchProvider {
  readonly source = "amazon" as const;

  private readonly baseUrl: string;
  private readonly userAgent: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: AmazonScrapingProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://www.amazon.com.br";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  }

  async search(input: ProductSearchInput): Promise<ProductOfferCandidate[]> {
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 3_600_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new AmazonScrapingSearchError("circuit_open", "Amazon scraper circuit is cooling down after repeated blocks");
    }
    if (this.circuitOpenedAt != null) {
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
    }

    const query = buildAmazonSearchQuery(input);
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

      const blocked = detectAmazonBlock(html);
      if (blocked) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
        throw new AmazonScrapingSearchError("blocked", blocked);
      }
      this.consecutiveFailures = 0;
    } catch (error) {
      if (error instanceof AmazonScrapingSearchError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new AmazonScrapingSearchError("scrape_failed", message);
    }

    const offers = parseAmazonSearchHtml(html, url, limit);
    if (offers.length === 0) {
      throw new AmazonScrapingSearchError("empty_results", "No priced Amazon offers found in search HTML");
    }
    return offers;
  }

  private buildSearchUrl(query: string): URL {
    const url = new URL("/s", this.baseUrl);
    url.searchParams.set("k", query);
    return url;
  }
}

function extractAttr(html: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(html);
  if (!match?.[1]) return undefined;
  const value = stripHtml(match[1]).trim();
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

function createExternalId(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}
