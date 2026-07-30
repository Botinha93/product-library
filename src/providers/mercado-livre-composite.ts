import type {
  EmptySearchDetail,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "../types.js";
import type { MercadoLivreProvider } from "./mercado-livre.js";
import type { MercadoLivreScrapingProvider } from "./mercado-livre-scraping.js";

export type MercadoLivreCompositeProviderConfig = {
  scraping: MercadoLivreScrapingProvider;
  /** Optional OAuth API provider used to enrich scraped offers. */
  api?: MercadoLivreProvider;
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
 * Merge scraped (priced) Mercado Livre offers with OAuth API metadata.
 *
 * Scraped offers are primary. API results enrich matching rows with MLB id /
 * image / seller when the scrape is missing them. Unmatched API rows are not
 * appended (scraping is the preferred search path when the toggle is on).
 */
export function mergeMercadoLivreOffers(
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
      sellerName: offer.sellerName ?? api.sellerName,
      availableQuantity: offer.availableQuantity ?? api.availableQuantity,
      soldQuantity: offer.soldQuantity ?? api.soldQuantity,
      condition: offer.condition ?? api.condition,
      raw: {
        scraped: offer.raw,
        api: api.raw,
        merged: true,
      },
    };
  });
}

/**
 * Mercado Livre provider that prefers browser scraping for search and optionally
 * enriches results with the OAuth API when the seller is connected.
 */
export class MercadoLivreCompositeProvider implements ProductSearchProvider {
  readonly source = "mercadolivre" as const;
  /** The scraping half drives Chromium, so the composite counts as browser work. */
  readonly usesBrowser = true;

  constructor(private readonly config: MercadoLivreCompositeProviderConfig) {}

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
    return mergeMercadoLivreOffers(scraped, apiOffers);
  }
}
