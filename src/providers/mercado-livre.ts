import { clampLimit, fetchJson } from "../http.js";
import type { AccessTokenProvider } from "../auth.js";
import type {
  EmptySearchDetail,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "../types.js";

type MercadoLivreSearchResponse = {
  results?: MercadoLivreItem[];
};

type MercadoLivreItem = {
  id: string;
  title: string;
  price?: number;
  currency_id?: string;
  available_quantity?: number;
  sold_quantity?: number;
  condition?: string;
  permalink?: string;
  thumbnail?: string;
  seller?: {
    nickname?: string;
  };
};

/**
 * Configuration for the Mercado Livre search provider.
 *
 * Pass either a static `accessToken` or a `tokenProvider` that resolves the
 * current token at request time. The default `siteId` is `MLB` for Brazil.
 */
export type MercadoLivreProviderConfig = {
  /** Mercado Livre site ID. Defaults to `MLB` for Brazil. */
  siteId?: string;
  /** API base URL override. Defaults to `https://api.mercadolibre.com`. */
  baseUrl?: string;
} & (
  | {
      /** OAuth access token to send as `Authorization: Bearer ...`. */
      accessToken: string;
      tokenProvider?: never;
    }
  | {
      accessToken?: never;
      /** Callback used to resolve the latest OAuth access token for each request. */
      tokenProvider: AccessTokenProvider;
    }
);

/**
 * Mercado Livre provider backed by the official Mercado Livre HTTP API.
 */
export class MercadoLivreProvider implements ProductSearchProvider {
  /** Normalized source identifier used in results and errors. */
  readonly source = "mercadolivre" as const;
  /** Official HTTP API — no browser, so it never enters the browser queue. */
  readonly usesBrowser = false;

  private readonly siteId: string;
  private readonly baseUrl: string;
  private readonly accessToken?: string;
  private readonly tokenProvider?: AccessTokenProvider;

  constructor(config: MercadoLivreProviderConfig) {
    this.siteId = config.siteId ?? "MLB";
    this.baseUrl = config.baseUrl ?? "https://api.mercadolibre.com";
    this.accessToken = config.accessToken;
    this.tokenProvider = config.tokenProvider;
  }

  /**
   * Search Mercado Livre using EAN, GTIN, brand, MPN, and title as a combined query.
   */
  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    const token = await this.resolveToken();
    const query = buildSearchQuery(input);
    const url = new URL(`/sites/${this.siteId}/search`, this.baseUrl);

    url.searchParams.set("q", query);
    url.searchParams.set("limit", String(clampLimit(input.limit)));

    if (input.offset !== undefined) {
      url.searchParams.set("offset", String(Math.max(0, input.offset)));
    }
    if (input.category) {
      url.searchParams.set("category", input.category);
    }
    if (input.sellerId) {
      url.searchParams.set("seller_id", input.sellerId);
    }
    if (input.sort) {
      url.searchParams.set("sort", input.sort);
    }

    const data = await fetchJson<MercadoLivreSearchResponse>(this.source, url, { ...authInit(token), signal: control.signal });
    const offers = (data.results ?? []).map(mapMercadoLivreItem);
    control.onOffers?.(offers);
    return offers;
  }

  /**
   * Fetch a single Mercado Livre item by item ID.
   */
  async getById(id: string): Promise<ProductOfferCandidate | null> {
    if (!id.trim()) {
      return null;
    }

    const token = await this.resolveToken();
    const url = new URL(`/items/${id}`, this.baseUrl);
    const item = await fetchJson<MercadoLivreItem>(this.source, url, authInit(token));
    return mapMercadoLivreItem(item);
  }

  private async resolveToken(): Promise<string> {
    if (this.tokenProvider) {
      return this.tokenProvider();
    }
    if (this.accessToken) {
      return this.accessToken;
    }
    throw new Error(
      "Mercado Livre requires an access token — pass accessToken in config " +
        "or supply a tokenProvider. " +
        "Unauthenticated access to /sites/MLB/search returns 403.",
    );
  }
}

function authInit(token: string): RequestInit {
  return { headers: { authorization: `Bearer ${token}` } };
}

function buildSearchQuery(input: ProductSearchInput): string {
  const query = [input.ean, input.gtin, input.brand, input.mpn, input.title]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(" ")
    .trim();

  if (!query) {
    throw new Error("Mercado Livre search requires at least title, ean, gtin, brand, or mpn");
  }

  return query;
}

function mapMercadoLivreItem(item: MercadoLivreItem): ProductOfferCandidate {
  return {
    source: "mercadolivre",
    externalId: item.id,
    title: item.title,
    price: item.price,
    currency: item.currency_id,
    url: item.permalink,
    sellerName: item.seller?.nickname,
    imageUrl: item.thumbnail,
    availableQuantity: item.available_quantity,
    soldQuantity: item.sold_quantity,
    condition: item.condition,
    raw: item,
  };
}
