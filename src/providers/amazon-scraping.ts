import crypto from "node:crypto";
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

export type AmazonScrapingErrorCode = "scrape_failed" | "blocked" | "circuit_open" | "empty_results";

export class AmazonScrapingSearchError extends Error {
  readonly code: AmazonScrapingErrorCode;

  constructor(code: AmazonScrapingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AmazonScrapingSearchError";
    this.code = code;
  }
}

export type AmazonScrapingProviderConfig = ScrapeProxyHooks & {
  /** Collect rendered HTML for a search URL (Playwright). */
  pageCollector: (url: URL, headers: Record<string, string>, control?: { signal?: AbortSignal }) => Promise<string>;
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
  return buildMarketplaceSearchTerms(input).primary;
}

/** Build Amazon Brazil's canonical browser-search URL. */
export function buildAmazonSearchUrl(
  query: string,
  baseUrl = "https://www.amazon.com.br",
): URL {
  const url = new URL("/s", baseUrl);
  url.searchParams.set("k", query);
  return url;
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

/**
 * Split search HTML into `(asin, cardHtml)` pairs.
 *
 * Amazon emits `data-asin` before `data-component-type` and periodically renames
 * the marker attribute, so cards are located by `data-asin` and the marker is
 * only used to skip non-product rows when it is present somewhere on the page.
 */
function splitAmazonCards(html: string): Array<{ asin: string; cardHtml: string }> {
  const tagPattern = /<div[^>]*\bdata-asin=["']([^"']*)["'][^>]*>/gi;
  const tags: Array<{ asin: string; tag: string; start: number; end: number }> = [];
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(html)) !== null) {
    tags.push({
      asin: (match[1] ?? "").trim(),
      tag: match[0],
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  const isSearchResult = (tag: string) =>
    /\bdata-(?:component-type|csa-c-content-id)=["'](?:s-search-result|sp-sponsored-result)["']/i.test(
      tag,
    );
  const marked = tags.filter((entry) => isSearchResult(entry.tag));
  const selected = marked.length > 0 ? marked : tags;

  return selected
    .filter((entry) => entry.asin && entry.asin !== "0")
    .map((entry, index) => {
      const next = selected[index + 1];
      return { asin: entry.asin, cardHtml: html.slice(entry.end, next ? next.start : html.length) };
    });
}

function extractAmazonTitle(cardHtml: string): string | undefined {
  return (
    extractAttr(cardHtml, /<h2[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i) ??
    extractAttr(cardHtml, /<h2[^>]*\baria-label=["']([^"']+)["']/i) ??
    extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-size-base-plus[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) ??
    extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-text-normal[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) ??
    extractAttr(cardHtml, /<h2[^>]*>([\s\S]*?)<\/h2>/i)
  );
}

function extractAmazonPrice(cardHtml: string): number | undefined {
  // Strikethrough list prices live in `a-text-price`; drop them before matching.
  const withoutStrikethrough = cardHtml.replace(
    /<span[^>]*class=["'][^"']*a-text-price[^"']*["'][^>]*>[\s\S]*?<\/span>\s*<\/span>/gi,
    " ",
  );
  const priceText =
    extractAttr(
      withoutStrikethrough,
      /class=["'][^"']*\ba-price\b[^"']*["'][^>]*>\s*<span[^>]*class=["'][^"']*a-offscreen[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    ) ??
    extractAttr(withoutStrikethrough, /<span[^>]*class=["'][^"']*a-offscreen[^"']*["'][^>]*>([\s\S]*?)<\/span>/i) ??
    extractAttr(cardHtml, /<span[^>]*class=["'][^"']*a-offscreen[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
  const fromOffscreen = normalizeAmazonPrice(priceText);
  if (fromOffscreen != null) return fromOffscreen;

  const whole = extractAttr(
    withoutStrikethrough,
    /<span[^>]*class=["'][^"']*a-price-whole[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
  );
  if (!whole) return undefined;
  const fraction = extractAttr(
    withoutStrikethrough,
    /<span[^>]*class=["'][^"']*a-price-fraction[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
  );
  return normalizeAmazonPrice(fraction ? `${whole},${fraction}` : whole);
}

function parseAmazonSearchCards(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const seen = new Set<string>();

  for (const { asin, cardHtml } of splitAmazonCards(html)) {
    if (seen.has(asin)) continue;

    const title = extractAmazonTitle(cardHtml);
    if (!title) continue;

    const price = extractAmazonPrice(cardHtml);
    if (price == null) continue;
    seen.add(asin);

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
  /** Drives Chromium — the caller serializes these per site. */
  readonly usesBrowser = true;

  private readonly baseUrl: string;
  private readonly userAgent: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: AmazonScrapingProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://www.amazon.com.br";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  }

  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    throwIfAborted(control.signal);
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 3_600_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new AmazonScrapingSearchError("circuit_open", "Amazon scraper circuit is cooling down after repeated blocks");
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
      let html: string;
      try {
        const minDelay = Math.max(0, this.config.minDelayMs ?? 5_000);
        const maxDelay = Math.max(minDelay, this.config.maxDelayMs ?? 15_000);
        await abortableDelay(minDelay + Math.random() * (maxDelay - minDelay), control.signal);

        html = await this.config.pageCollector(url, {
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
          "accept-language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
          "accept-encoding": "gzip, deflate, br",
          referer: "https://www.google.com/",
          "user-agent": this.userAgent,
        }, control);

        const blocked = detectAmazonBlock(html);
        if (blocked) {
          throw new AmazonScrapingSearchError("blocked", blocked);
        }
        this.consecutiveFailures = 0;
      } catch (error) {
        if (error instanceof AmazonScrapingSearchError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new AmazonScrapingSearchError("scrape_failed", message);
      }

      return parseAmazonSearchHtml(html, url, limit);
    }, control).catch((error) => {
      if (error instanceof AmazonScrapingSearchError && error.code === "blocked") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
      }
      throw error;
    });
  }

  private buildSearchUrl(query: string): URL {
    return buildAmazonSearchUrl(query, this.baseUrl);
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
