import crypto from "node:crypto";
import { clampLimit, fetchWithRetry } from "../http.js";
import { buildMarketplaceSearchTerms } from "../search-terms.js";
import { withProxyRotationOnBlock, type ScrapeProxyHooks } from "../scrape-proxy-retry.js";
import { abortableDelay, throwIfAborted } from "../abort.js";
import {
  type EmptySearchDetail,
  type ProductOfferCandidate,
  type ProductSearchControl,
  type ProductSearchInput,
  type ProductSearchProvider,
} from "../types.js";

export type GoogleShoppingErrorCode = "scrape_failed" | "blocked" | "circuit_open" | "llm_empty" | "parse_error";

export class GoogleShoppingSearchError extends Error {
  readonly code: GoogleShoppingErrorCode;

  constructor(code: GoogleShoppingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "GoogleShoppingSearchError";
    this.code = code;
  }
}

/**
 * Context passed to a Google Shopping LLM extractor.
 *
 * The provider scrapes the Google Shopping result page, turns the page into
 * compact evidence, builds a prompt, then calls this extractor.
 */
export type GoogleShoppingExtractInput = {
  signal?: AbortSignal;
  /** Original normalized search input supplied by the caller. */
  searchInput: ProductSearchInput;
  /** Query string used for the Google Shopping request. */
  query: string;
  /** Full Google Shopping search URL that was fetched. */
  searchUrl: string;
  /** Language sent to Google, such as `pt-BR`. */
  language: string;
  /** Country code sent to Google, such as `br`. */
  country: string;
  /** Maximum number of offers the extractor should return. */
  limit: number;
  /** Scraped page text and outbound links available to the extractor. */
  evidence: GoogleShoppingEvidence;
  /** Ready-to-send prompt containing search context, rules, evidence, and links. */
  prompt: string;
};

/**
 * Offer shape an LLM extractor should return for Google Shopping results.
 *
 * Missing optional fields are allowed. The provider validates, normalizes, and
 * maps these items into `ProductOfferCandidate` values.
 */
export type GoogleShoppingExtractedOffer = {
  /** Stable ID from the extractor, if one is known. A hash is generated otherwise. */
  externalId?: string;
  /** Product or offer title. Empty titles are discarded. */
  title: string;
  /** Price as a number or localized string, for example `R$ 1.234,56`. */
  price?: number | string | null;
  /** Currency code. Defaults to BRL when omitted. */
  currency?: "BRL" | string | null;
  /** Product, merchant, or Google Shopping product URL. */
  url?: string | null;
  /** Merchant or store name. */
  sellerName?: string | null;
  /** Primary image URL, when visible in evidence. */
  imageUrl?: string | null;
  /** Available quantity, if the extractor can infer it from evidence. */
  availableQuantity?: number | null;
  /** Sold quantity, if visible in evidence. */
  soldQuantity?: number | null;
  /** Condition or status label, if visible in evidence. */
  condition?: string | null;
  /** Optional extractor confidence from 0 to 1. Stored in `raw.extracted`. */
  confidence?: number | null;
};

/**
 * Function that turns scraped Google Shopping evidence into structured offers.
 *
 * Implement this with your LLM provider of choice. Return only offers grounded
 * in the provided evidence.
 */
export type GoogleShoppingExtractor = (
  input: GoogleShoppingExtractInput,
) => Promise<GoogleShoppingExtractedOffer[]>;

/**
 * Compact evidence extracted from a Google Shopping HTML result page.
 */
export type GoogleShoppingEvidence = {
  /** Visible page text after script/style tags and markup are stripped. */
  text: string;
  /** Product, merchant, or Google product links found in anchors. */
  links: Array<{
    /** Anchor text, when available. */
    text?: string;
    /** Absolute URL. Google redirect URLs are resolved when possible. */
    url: string;
  }>;
};

/**
 * Configuration for the Google Shopping scraping provider.
 */
export type GoogleShoppingProviderConfig = ScrapeProxyHooks & {
  /** LLM extractor used to turn scraped evidence into structured offers. */
  extractor: GoogleShoppingExtractor;
  /** Search endpoint override. Defaults to `https://www.google.com/search`. */
  baseUrl?: string;
  /** Google `gl` country parameter. Defaults to `br`. */
  country?: string;
  /** Google `hl` language parameter and Accept-Language header. Defaults to `pt-BR`. */
  language?: string;
  /** User agent header for the scraping request. */
  userAgent?: string;
  /** Maximum evidence text length passed to the extractor. Defaults to 24000. */
  maxEvidenceChars?: number;
  /** Fetch implementation override for tests, proxies, or custom runtimes. */
  fetchImpl?: typeof fetch;
  /** Optional self-operated rendered-page collector (for example Chromium). */
  htmlProvider?: (url: URL, headers: Record<string, string>, control?: { signal?: AbortSignal }) => Promise<string>;
  minDelayMs?: number;
  maxDelayMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
};

const BLOCK_PATTERNS = [
  /unusual traffic/i,
  /detected unusual traffic/i,
  /not a robot/i,
  /captcha/i,
  /consent\.google/i,
  /before you continue to google/i,
];

export function detectGoogleShoppingBlock(html: string): string | null {
  if (html.trim().length < 200) return "empty_or_short_page";
  const match = BLOCK_PATTERNS.find((pattern) => pattern.test(html));
  return match ? `block_page:${match.source}` : null;
}

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

/**
 * Google Shopping provider using search-page scraping plus caller-supplied LLM extraction.
 *
 * Google does not provide an official Shopping search API for this use case.
 * The provider may fail if Google blocks requests or changes page markup.
 */
export class GoogleShoppingProvider implements ProductSearchProvider {
  /** Normalized source identifier used in results and errors. */
  readonly source = "googleshopping" as const;
  /** Drives Chromium — the caller serializes these per site. */
  readonly usesBrowser = true;

  private readonly baseUrl: string;
  private readonly country: string;
  private readonly language: string;
  private readonly userAgent: string;
  private readonly maxEvidenceChars: number;
  private readonly fetchImpl: typeof fetch;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: GoogleShoppingProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://www.google.com/search";
    this.country = config.country ?? "br";
    this.language = config.language ?? "pt-BR";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
    this.maxEvidenceChars = config.maxEvidenceChars ?? 24_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  /**
   * Search Google Shopping, extract page evidence, and normalize LLM-extracted offers.
   */
  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    throwIfAborted(control.signal);
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 300_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new GoogleShoppingSearchError("circuit_open", "Collector circuit is cooling down after repeated blocks");
    }
    if (this.circuitOpenedAt != null) {
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
    }
    const query = buildSearchQuery(input);
    const limit = clampLimit(input.limit);
    const url = this.buildSearchUrl(query, limit);

    const html = await withProxyRotationOnBlock(this.config, async () => {
      const headers = {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": this.language,
        "user-agent": this.userAgent,
      };
      const minDelay = Math.max(0, this.config.minDelayMs ?? 1_500);
      const maxDelay = Math.max(minDelay, this.config.maxDelayMs ?? 4_000);
      await abortableDelay(minDelay + Math.random() * (maxDelay - minDelay), control.signal);

      let pageHtml: string;
      try {
        if (this.config.htmlProvider) {
          pageHtml = await this.config.htmlProvider(url, headers, control);
        } else {
          const response = await (this.config.fetchImpl
            ? this.fetchImpl(url, {
              headers,
              signal: control.signal,
              })
            : fetchWithRetry(this.source, url, {
                headers,
              }));

          if (!response.ok) {
            throw new GoogleShoppingSearchError(
              "scrape_failed",
              `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`,
            );
          }

          pageHtml = await response.text();
        }

        const blocked = detectGoogleShoppingBlock(pageHtml);
        if (blocked) {
          throw new GoogleShoppingSearchError("blocked", blocked);
        }
        this.consecutiveFailures = 0;
        return pageHtml;
      } catch (error) {
        if (error instanceof GoogleShoppingSearchError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new GoogleShoppingSearchError("scrape_failed", message);
      }
    }, control).catch((error) => {
      if (error instanceof GoogleShoppingSearchError && error.code === "blocked") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
      }
      throw error;
    });

    const evidence = extractGoogleShoppingEvidence(html, url, this.maxEvidenceChars);
    const prompt = buildGoogleShoppingExtractionPrompt({
      input,
      query,
      searchUrl: url.toString(),
      language: this.language,
      country: this.country,
      limit,
      evidence,
    });

    let extracted: GoogleShoppingExtractedOffer[];
    try {
      const result = await this.config.extractor({
        signal: control.signal,
        searchInput: input,
        query,
        searchUrl: url.toString(),
        language: this.language,
        country: this.country,
        limit,
        evidence,
        prompt,
      });

      if (!Array.isArray(result)) {
        throw new GoogleShoppingSearchError(
          "parse_error",
          "Google Shopping extractor must return an array of offers",
        );
      }
      extracted = result;
    } catch (error) {
      if (error instanceof GoogleShoppingSearchError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new GoogleShoppingSearchError("parse_error", message);
    }

    const emptyDetail = (reason: EmptySearchDetail["reason"]): EmptySearchDetail => ({
      source: this.source,
      reason,
      query,
      attempts: [query],
      url: url.toString(),
      evidenceChars: evidence.text.length,
    });

    // A clean scrape that yields nothing is a search-quality problem, not a failure:
    // the page loaded and the IP was not blocked. Reporting it as an error made a bad
    // query indistinguishable from a block and kept the product queued forever.
    if (extracted.length === 0) {
      control.onEmpty?.(emptyDetail("extractor_returned_nothing"));
      return [];
    }

    const offers = extracted
      .map((item, index) => mapGoogleShoppingOffer(item, index, query, url.toString()))
      .filter((item): item is ProductOfferCandidate => item !== null)
      .slice(0, limit);

    if (offers.length === 0) {
      control.onEmpty?.(emptyDetail("all_offers_rejected"));
      return [];
    }

    control.onOffers?.(offers);
    return offers;
  }

  private buildSearchUrl(query: string, limit: number): URL {
    const url = new URL(this.baseUrl);
    url.searchParams.set("tbm", "shop");
    url.searchParams.set("q", query);
    url.searchParams.set("gl", this.country);
    url.searchParams.set("hl", this.language);
    url.searchParams.set("num", String(limit));

    return url;
  }
}

/**
 * Build the default LLM prompt used by `GoogleShoppingProvider`.
 *
 * Exported so callers can preview, test, or customize extractor behavior.
 */
export function buildGoogleShoppingExtractionPrompt(input: {
  input: ProductSearchInput;
  query: string;
  searchUrl: string;
  language: string;
  country: string;
  limit: number;
  evidence: GoogleShoppingEvidence;
}): string {
  return [
    "Extract Google Shopping search-result offers into JSON.",
    "",
    "Return only a JSON array. Each item must use this shape:",
    JSON.stringify(
      {
        title: "string",
        price: 0,
        currency: "BRL",
        url: "string",
        sellerName: "string",
        imageUrl: "string",
        condition: "string",
        confidence: 0.0,
      },
      null,
      2,
    ),
    "",
    "Rules:",
    "- Use only offers visible in the supplied evidence.",
    "- Prefer complete product offers with title, price, seller, and URL.",
    "- Do not invent missing prices, sellers, URLs, or IDs.",
    "- Normalize prices as numbers using decimal points, without currency symbols.",
    "- Use BRL when the evidence shows Brazilian real prices.",
    `- Return at most ${input.limit} items.`,
    "",
    "Search context:",
    JSON.stringify(
      {
        searchInput: input.input,
        query: input.query,
        searchUrl: input.searchUrl,
        language: input.language,
        country: input.country,
      },
      null,
      2,
    ),
    "",
    "Evidence:",
    input.evidence.text,
    "",
    "Links:",
    JSON.stringify(input.evidence.links, null, 2),
  ].join("\n");
}

/**
 * Extract compact text and links from a Google Shopping HTML result page.
 *
 * Exported for tests and for callers that want to inspect evidence before
 * sending it to an LLM.
 */
export function extractGoogleShoppingEvidence(
  html: string,
  searchUrl: URL,
  maxChars = 24_000,
): GoogleShoppingEvidence {
  const links = extractLinks(html, searchUrl).slice(0, 80);
  const text = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(div|p|li|h\d|span|a)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+\n/g, "\n")
      .replace(/\n\s+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
  );

  return {
    text: text.slice(0, maxChars),
    links,
  };
}

export function buildSearchQuery(input: ProductSearchInput): string {
  return buildMarketplaceSearchTerms(input).primary;
}

function mapGoogleShoppingOffer(
  item: GoogleShoppingExtractedOffer,
  index: number,
  query: string,
  searchUrl: string,
): ProductOfferCandidate | null {
  const title = typeof item.title === "string" ? item.title.trim() : "";
  if (!title) {
    return null;
  }

  const url = normalizeOptionalString(item.url);
  const sellerName = normalizeOptionalString(item.sellerName);
  const price = normalizeGoogleShoppingPrice(item.price);
  const externalId =
    normalizeOptionalString(item.externalId) ??
    createExternalId([url, title, sellerName, price?.toString(), String(index)].join("|"));

  return {
    source: "googleshopping",
    externalId,
    title,
    price,
    currency: normalizeOptionalString(item.currency) ?? "BRL",
    url,
    sellerName,
    imageUrl: normalizeOptionalString(item.imageUrl),
    availableQuantity: normalizeOptionalNumber(item.availableQuantity),
    soldQuantity: normalizeOptionalNumber(item.soldQuantity),
    condition: normalizeOptionalString(item.condition),
    raw: {
      extracted: item,
      query,
      searchUrl,
    },
  };
}

export function normalizeGoogleShoppingPrice(
  value: number | string | null | undefined,
): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const cleaned = value
    .replace(/[^\d,.-]/g, "")
    .replace(/\.(?=\d{3}(?:\D|$))/g, "")
    .replace(",", ".");
  if (!cleaned) return undefined;
  const parsed = Number(cleaned);

  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeOptionalNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function createExternalId(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function extractLinks(html: string, searchUrl: URL): GoogleShoppingEvidence["links"] {
  const links: GoogleShoppingEvidence["links"] = [];
  const seen = new Set<string>();
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;

  while ((match = anchorPattern.exec(html)) !== null) {
    const attrs = match[1] ?? "";
    const hrefMatch = /\bhref=(["'])(.*?)\1/i.exec(attrs);
    if (!hrefMatch) {
      continue;
    }

    const url = normalizeGoogleLink(decodeHtmlEntities(hrefMatch[2] ?? ""), searchUrl);
    if (!url || seen.has(url)) {
      continue;
    }

    seen.add(url);
    links.push({
      text: stripHtml(match[2] ?? "").slice(0, 240) || undefined,
      url,
    });
  }

  return links;
}

function normalizeGoogleLink(href: string, searchUrl: URL): string | null {
  if (!href || href.startsWith("#") || href.startsWith("javascript:")) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(href, searchUrl);
  } catch {
    return null;
  }

  if (url.pathname === "/url" && url.searchParams.get("q")) {
    return url.searchParams.get("q");
  }

  if (isGoogleHost(url.hostname) && url.pathname.startsWith("/shopping/product/")) {
    return url.toString();
  }

  if (!isGoogleHost(url.hostname)) {
    return url.toString();
  }

  return null;
}

function isGoogleHost(hostname: string): boolean {
  return /(^|\.)google\.[a-z.]+$/i.test(hostname);
}

function stripHtml(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_match, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    );
}
