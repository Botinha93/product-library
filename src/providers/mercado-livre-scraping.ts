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

export type MercadoLivreScrapingErrorCode =
  | "scrape_failed"
  | "blocked"
  | "circuit_open"
  | "empty_results";

export class MercadoLivreScrapingSearchError extends Error {
  readonly code: MercadoLivreScrapingErrorCode;

  constructor(code: MercadoLivreScrapingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "MercadoLivreScrapingSearchError";
    this.code = code;
  }
}

export type MercadoLivreScrapingProviderConfig = ScrapeProxyHooks & {
  /** Collect rendered HTML for a search URL (Playwright). */
  pageCollector: (url: URL, headers: Record<string, string>, control?: { signal?: AbortSignal }) => Promise<string>;
  /** Lista search host. Defaults to `https://lista.mercadolivre.com.br`. */
  listaBaseUrl?: string;
  /** Fallback search host. Defaults to `https://www.mercadolivre.com.br`. */
  siteBaseUrl?: string;
  userAgent?: string;
  minDelayMs?: number;
  maxDelayMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
};

const BLOCK_PATTERNS = [
  /captcha/i,
  /unusual traffic/i,
  /verifique que você não é um robô/i,
  /are you a robot/i,
  /access denied/i,
  /security check/i,
  /pardon our interruption/i,
];

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/**
 * Detect Mercado Livre bot-check / captcha pages before parsing search results.
 */
export function detectMercadoLivreBlock(html: string): string | null {
  if (html.trim().length < 200) return "empty_or_short_page";
  const match = BLOCK_PATTERNS.find((pattern) => pattern.test(html));
  return match ? `block_page:${match.source}` : null;
}

export function buildMercadoLivreSearchQuery(input: ProductSearchInput): string {
  return buildMarketplaceSearchTerms(input).primary;
}

/** Convert a free-text query into an ML lista slug (`spaces` → `-`). */
export function toListaSlug(query: string): string {
  return query
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

/**
 * Parse Mercado Livre search HTML into priced offer candidates.
 *
 * Primary: `ui-search-layout__item` cards.
 * Fallback: embedded `__PRELOADED_STATE__` / item JSON blobs.
 */
export function parseMercadoLivreSearchHtml(
  html: string,
  searchUrl: URL,
  limit: number,
): ProductOfferCandidate[] {
  const fromCards = parseMercadoLivreCards(html, searchUrl);
  if (fromCards.length > 0) return fromCards.slice(0, limit);
  return parseMercadoLivreEmbeddedJson(html, searchUrl).slice(0, limit);
}

function parseMercadoLivreCards(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];
  const seen = new Set<string>();

  const cardPattern =
    /<(?:li|motion\.li|div)[^>]*class=["'][^"']*(?:ui-search-layout__item|poly-card)[^"']*["'][^>]*>([\s\S]*?)(?=<(?:li|motion\.li|div)[^>]*class=["'][^"']*(?:ui-search-layout__item|poly-card)[^"']*["']|$)/gi;
  let match: RegExpExecArray | null;

  while ((match = cardPattern.exec(html)) !== null) {
    const cardHtml = match[1] ?? "";
    const href =
      extractHref(cardHtml, /href=["'](https?:\/\/[^"']*mercadoli[nv][re]e\.com\.br\/[^"']+)["']/i) ??
      extractHref(cardHtml, /href=["'](\/[^"']*MLB-?\d+[^"']*)["']/i);
    if (!href) continue;

    const url = absolutize(href, searchUrl);
    const idMatch = /MLB-?(\d+)/i.exec(url) ?? /MLB-?(\d+)/i.exec(cardHtml);
    const externalId = idMatch ? `MLB${idMatch[1]}` : createExternalId(url);
    if (seen.has(externalId)) continue;

    const title =
      extractText(cardHtml, /class=["'][^"']*ui-search-item__title[^"']*["'][^>]*>([\s\S]*?)<\//i) ??
      extractText(cardHtml, /class=["'][^"']*poly-component__title[^"']*["'][^>]*>([\s\S]*?)<\//i) ??
      extractText(cardHtml, /title=["']([^"']+)["']/i);
    if (!title || title.length < 3) continue;

    // The previous (crossed-out) price is rendered inside <s>; keep only the current one.
    const priceHtml = cardHtml.replace(/<s\b[^>]*>[\s\S]*?<\/s>/gi, " ");
    const priceScope = extractPolyPriceScope(priceHtml);
    const priceText =
      extractText(
        priceScope,
        /class=["'][^"']*andes-money-amount__fraction[^"']*["'][^>]*>([\s\S]*?)<\//i,
      ) ??
      extractText(priceScope, /class=["'][^"']*price-tag-fraction[^"']*["'][^>]*>([\s\S]*?)<\//i) ??
      extractText(priceScope, /R\$\s*[\d.,]+/);
    const cents =
      extractText(
        priceScope,
        /class=["'][^"']*andes-money-amount__cents[^"']*["'][^>]*>([\s\S]*?)<\//i,
      ) ??
      extractText(priceScope, /class=["'][^"']*price-tag-cents[^"']*["'][^>]*>([\s\S]*?)<\//i);
    const price = normalizeMercadoLivrePrice(
      cents ? `${stripHtml(priceText ?? "")},${stripHtml(cents)}` : priceText,
    );
    if (price == null) continue;

    const sellerName =
      extractText(cardHtml, /class=["'][^"']*ui-search-official-store-label[^"']*["'][^>]*>([\s\S]*?)<\//i) ??
      extractText(cardHtml, /class=["'][^"']*ui-search-item__group__element[^"']*seller[^"']*["'][^>]*>([\s\S]*?)<\//i);
    const imageUrl =
      extractHref(cardHtml, /<(?:img)[^>]*(?:data-src|src)=["']([^"']+)["']/i) ?? undefined;

    seen.add(externalId);
    offers.push({
      source: "mercadolivre",
      externalId,
      title: stripHtml(title).slice(0, 500),
      price,
      currency: "BRL",
      url,
      sellerName: sellerName ? stripHtml(sellerName) : undefined,
      imageUrl,
      raw: { scraped: true, searchUrl: searchUrl.toString() },
    });
  }

  return offers;
}

function parseMercadoLivreEmbeddedJson(html: string, searchUrl: URL): ProductOfferCandidate[] {
  const offers: ProductOfferCandidate[] = [];

  const preloaded =
    /window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\});?\s*(?:<\/script>|$)/i.exec(html) ??
    /<script[^>]*id=["']__PRELOADED_STATE__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (preloaded?.[1]) {
    try {
      walkJsonForItems(JSON.parse(preloaded[1]) as unknown, searchUrl, offers);
    } catch {
      // ignore malformed state
    }
  }

  // Fallback: MLB item blobs in any script
  const itemPattern =
    /"id"\s*:\s*"(MLB\d+)"[\s\S]{0,600}?"title"\s*:\s*"((?:\\.|[^"\\])*)"[\s\S]{0,600}?"price"\s*:\s*(\d+(?:\.\d+)?)/gi;
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(html)) !== null) {
    const externalId = match[1]!;
    const title = decodeJsonString(match[2] ?? "");
    const price = normalizeMercadoLivrePrice(Number(match[3]));
    if (!title || price == null) continue;
    offers.push({
      source: "mercadolivre",
      externalId,
      title,
      price,
      currency: "BRL",
      url: `https://produto.mercadolivre.com.br/${externalId}`,
      raw: { scraped: true, embedded: true, searchUrl: searchUrl.toString() },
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
  if (depth > 14 || node == null) return;
  if (Array.isArray(node)) {
    for (const child of node) walkJsonForItems(child, searchUrl, out, depth + 1);
    return;
  }
  if (typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const id = record.id ?? record.item_id ?? record.itemId;
  const title = record.title ?? record.name;
  const priceRaw = record.price ?? record.amount;
  if (typeof id === "string" && /^MLB/i.test(id) && typeof title === "string") {
    const price = normalizeMercadoLivrePrice(
      typeof priceRaw === "object" && priceRaw && "amount" in (priceRaw as object)
        ? (priceRaw as { amount?: unknown }).amount
        : priceRaw,
    );
    if (price != null) {
      const permalink =
        typeof record.permalink === "string"
          ? record.permalink
          : typeof record.url === "string"
            ? record.url
            : `https://produto.mercadolivre.com.br/${id}`;
      const thumbnail =
        typeof record.thumbnail === "string"
          ? record.thumbnail
          : typeof record.picture_url === "string"
            ? record.picture_url
            : undefined;
      const seller =
        record.seller && typeof record.seller === "object"
          ? (record.seller as { nickname?: string }).nickname
          : typeof record.seller_name === "string"
            ? record.seller_name
            : undefined;
      out.push({
        source: "mercadolivre",
        externalId: id.toUpperCase().startsWith("MLB") ? id.toUpperCase().replace("MLB-", "MLB") : id,
        title,
        price,
        currency: "BRL",
        url: permalink,
        sellerName: seller,
        imageUrl: thumbnail,
        raw: { scraped: true, preloaded: true, searchUrl: searchUrl.toString() },
      });
    }
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") walkJsonForItems(value, searchUrl, out, depth + 1);
  }
}

export function normalizeMercadoLivrePrice(
  value: number | string | null | undefined | unknown,
): number | undefined {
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
 * Mercado Livre browser scraping provider — preferred search path when the
 * scraping toggle is on (public/API search may be blocked).
 */
export class MercadoLivreScrapingProvider implements ProductSearchProvider {
  readonly source = "mercadolivre" as const;
  /** Drives Chromium — the caller serializes these per site. */
  readonly usesBrowser = true;

  private readonly listaBaseUrl: string;
  private readonly siteBaseUrl: string;
  private readonly userAgent: string;
  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(private readonly config: MercadoLivreScrapingProviderConfig) {
    this.listaBaseUrl = config.listaBaseUrl ?? "https://lista.mercadolivre.com.br";
    this.siteBaseUrl = config.siteBaseUrl ?? "https://www.mercadolivre.com.br";
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
  }

  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    throwIfAborted(control.signal);
    const threshold = this.config.circuitFailureThreshold ?? 3;
    const cooldown = this.config.circuitCooldownMs ?? 3_600_000;
    if (this.circuitOpenedAt != null && Date.now() - this.circuitOpenedAt < cooldown) {
      throw new MercadoLivreScrapingSearchError(
        "circuit_open",
        "Mercado Livre scraper circuit is cooling down after repeated blocks",
      );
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
        url: this.buildSearchUrls(lastQuery)[0]?.toString(),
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
    for (const url of this.buildSearchUrls(query)) {
      const offers = await this.fetchSearchUrl(url, limit, threshold, control);
      if (offers.length > 0) return offers;
    }
    return [];
  }

  private async fetchSearchUrl(
    url: URL,
    limit: number,
    threshold: number,
    control: ProductSearchControl,
  ): Promise<ProductOfferCandidate[]> {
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

        const blocked = detectMercadoLivreBlock(html);
        if (blocked) {
          throw new MercadoLivreScrapingSearchError("blocked", blocked);
        }
        this.consecutiveFailures = 0;
      } catch (error) {
        if (error instanceof MercadoLivreScrapingSearchError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new MercadoLivreScrapingSearchError("scrape_failed", message);
      }

      return parseMercadoLivreSearchHtml(html, url, limit);
    }, control).catch((error) => {
      if (error instanceof MercadoLivreScrapingSearchError && error.code === "blocked") {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= threshold) this.circuitOpenedAt = Date.now();
      }
      throw error;
    });
  }

  private buildSearchUrls(query: string): URL[] {
    const urls: URL[] = [];
    const slug = toListaSlug(query);
    if (slug) {
      urls.push(new URL(`/${slug}`, this.listaBaseUrl));
    }
    const queryUrl = new URL("/s", this.siteBaseUrl);
    queryUrl.searchParams.set("q", query);
    if (!urls.some((candidate) => candidate.toString() === queryUrl.toString())) {
      urls.push(queryUrl);
    }
    return urls;
  }
}

function extractPolyPriceScope(cardHtml: string): string {
  const match = /class=["'][^"']*poly-price__current[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(
    cardHtml,
  );
  return match?.[1] ?? cardHtml;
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

function createExternalId(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}
