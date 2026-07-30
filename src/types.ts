/**
 * Marketplace adapter identifiers used in normalized search results and errors.
 */
export type MarketplaceSource = "mercadolivre" | "amazon" | "shopee" | "googleshopping";

/**
 * Search parameters accepted by every provider.
 *
 * Providers use the strongest identifiers they support first, such as EAN/GTIN,
 * then fall back to keyword-style searches using brand, MPN, and title.
 */
export type ProductSearchInput = {
  /** Product title or free-text query. */
  title?: string;
  /** European Article Number, commonly used in Brazilian product catalogs. */
  ean?: string;
  /** Global Trade Item Number. Used as a stronger product identifier when available. */
  gtin?: string;
  /** Brand or manufacturer name. */
  brand?: string;
  /** Manufacturer part number, model, or SKU-like identifier. */
  mpn?: string;
  /** Maximum number of results to request from each provider. */
  limit?: number;
  /** Provider-specific pagination offset, when supported. */
  offset?: number;
  /** Provider-specific category identifier, when supported. */
  category?: string;
  /** Provider-specific seller identifier, when supported. */
  sellerId?: string;
  /** Preferred result ordering, when supported by the provider. */
  sort?: "price_asc" | "price_desc" | "relevance";
};

/**
 * Normalized product or offer candidate returned by any marketplace provider.
 */
export type ProductOfferCandidate = {
  /** Marketplace that produced this candidate. */
  source: MarketplaceSource;
  /** Provider-specific item identifier, or a stable generated ID for scraped results. */
  externalId: string;
  /** Product or offer title as returned by the marketplace. */
  title: string;
  /** Numeric price normalized to decimal notation, when available. */
  price?: number;
  /** ISO-like currency code. Brazilian providers usually return BRL. */
  currency?: "BRL" | string;
  /** Public product or offer URL, when available. */
  url?: string;
  /** Seller or store display name, when available. */
  sellerName?: string;
  /** Primary product image URL, when available. */
  imageUrl?: string;
  /** Available inventory quantity, when the provider exposes it. */
  availableQuantity?: number;
  /** Historical sold quantity, when the provider exposes it. */
  soldQuantity?: number;
  /** Provider-specific condition or status label. */
  condition?: string;
  /** Original provider payload or extraction metadata for auditing/debugging. */
  raw: unknown;
};

/**
 * Why a provider returned no offers even though the scrape itself succeeded.
 *
 * This is a search-quality signal, not a failure: the page loaded, the IP was not
 * blocked, and nothing matched. Callers surface it so the query can be fixed.
 */
export type EmptySearchReason =
  | "no_results_on_page"
  | "extractor_returned_nothing"
  | "all_offers_rejected";

export type EmptySearchDetail = {
  source: MarketplaceSource;
  reason: EmptySearchReason;
  /** Query actually sent to the marketplace. */
  query: string;
  /** Every query variant attempted. */
  attempts: string[];
  /** URL of the last page inspected, when the provider scrapes pages. */
  url?: string;
  /** Size of the evidence handed to an extractor, when applicable. */
  evidenceChars?: number;
};

/**
 * Cancellation and incremental-result plumbing passed to every provider search.
 */
export type ProductSearchControl = {
  signal?: AbortSignal;
  /**
   * Called with each batch of offers as soon as it is parsed. Lets a caller keep
   * partial results when a later search-term attempt fails or is cancelled —
   * prospected data is never thrown away because a subsequent step failed.
   */
  onOffers?: (offers: ProductOfferCandidate[]) => void;
  /** Called when the scrape succeeded but produced nothing. */
  onEmpty?: (detail: EmptySearchDetail) => void;
};

/**
 * Contract implemented by every marketplace adapter.
 */
export interface ProductSearchProvider {
  /** Marketplace identifier for this provider. */
  readonly source: MarketplaceSource;
  /**
   * True when this provider drives a real browser, so the caller can serialize it
   * per site. Derived from configuration rather than assumed per source.
   */
  readonly usesBrowser?: boolean;
  /** Search for product or offer candidates using the normalized input shape. */
  search(input: ProductSearchInput, control?: ProductSearchControl): Promise<ProductOfferCandidate[]>;
  /** Fetch a single product or offer by provider-specific ID, when supported. */
  getById?(id: string): Promise<ProductOfferCandidate | null>;
}

/**
 * Error thrown when a marketplace HTTP API responds with a non-2xx status.
 */
export class MarketplaceApiError extends Error {
  constructor(
    /** Marketplace that returned the error. */
    public readonly source: MarketplaceSource,
    /** HTTP status returned by the marketplace. */
    public readonly status: number,
    message: string,
  ) {
    super(`${source} API error ${status}: ${message}`);
    this.name = "MarketplaceApiError";
  }
}
