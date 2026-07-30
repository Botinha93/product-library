import type {
  EmptySearchDetail,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "../types.js";
import type { AmazonSpApiProvider } from "./amazon-sp-api.js";
import type { AmazonScrapingProvider } from "./amazon-scraping.js";

export type AmazonCompositeProviderConfig = {
  scraping: AmazonScrapingProvider;
  /** Optional SP-API catalog provider used to enrich scraped offers. */
  api?: AmazonSpApiProvider;
};

function normalizeTitle(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function titlesOverlap(a: string, b: string): boolean {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (!left || !right) return false;
  if (left === right) return true;
  return left.includes(right) || right.includes(left);
}

/**
 * Merge scraped (priced) Amazon offers with SP-API catalog metadata.
 *
 * Scraped offers are primary. API results enrich matching rows with ASIN /
 * image when the scrape is missing them, and unused API rows without prices
 * are not appended (normalization would drop them anyway).
 */
export function mergeAmazonOffers(
  scraped: ProductOfferCandidate[],
  apiOffers: ProductOfferCandidate[],
): ProductOfferCandidate[] {
  if (apiOffers.length === 0) return scraped;

  const usedApi = new Set<number>();
  return scraped.map((offer) => {
    const byId = apiOffers.findIndex(
      (candidate, index) =>
        !usedApi.has(index) &&
        candidate.externalId &&
        offer.externalId &&
        candidate.externalId === offer.externalId,
    );
    const byTitle =
      byId >= 0
        ? byId
        : apiOffers.findIndex(
            (candidate, index) => !usedApi.has(index) && titlesOverlap(offer.title, candidate.title),
          );
    if (byTitle < 0) return offer;
    usedApi.add(byTitle);
    const api = apiOffers[byTitle]!;
    return {
      ...offer,
      externalId: offer.externalId || api.externalId,
      imageUrl: offer.imageUrl ?? api.imageUrl,
      url: offer.url ?? api.url,
      raw: {
        scraped: offer.raw,
        api: api.raw,
        merged: true,
      },
    };
  });
}

/**
 * Amazon provider that prefers browser scraping for live prices and optionally
 * enriches results with SP-API catalog metadata when credentials are present.
 */
export class AmazonCompositeProvider implements ProductSearchProvider {
  readonly source = "amazon" as const;
  /** The scraping half drives Chromium, so the composite counts as browser work. */
  readonly usesBrowser = true;

  constructor(private readonly config: AmazonCompositeProviderConfig) {}

  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    const tolerateProviderFailure = async (promise: Promise<ProductOfferCandidate[]>) => {
      try {
        return await promise;
      } catch (error) {
        if (control.signal?.aborted) throw control.signal.reason ?? error;
        return [] as ProductOfferCandidate[];
      }
    };
    const scrapedPromise = tolerateProviderFailure(this.config.scraping.search(input, control));
    const apiPromise = this.config.api
      ? tolerateProviderFailure(this.config.api.search(input, control))
      : Promise.resolve([] as ProductOfferCandidate[]);

    const [scraped, apiOffers] = await Promise.all([scrapedPromise, apiPromise]);
    return mergeAmazonOffers(scraped, apiOffers);
  }
}
