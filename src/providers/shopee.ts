import crypto from "node:crypto";
import { clampLimit, fetchJson } from "../http.js";
import type { AccessTokenProvider } from "../auth.js";
import type { ProductOfferCandidate, ProductSearchInput, ProductSearchProvider } from "../types.js";

type ShopeeSearchResponse = {
  response?: {
    item_list?: ShopeeItem[];
  };
  item_list?: ShopeeItem[];
};

type ShopeeItem = {
  item_id?: number;
  itemid?: number;
  item_name?: string;
  name?: string;
  price?: number;
  price_info?: Array<{
    current_price?: number;
  }>;
  currency?: string;
  image?: {
    image_url_list?: string[];
  };
  item_status?: string;
};

/**
 * Configuration for the Shopee Open Platform product search provider.
 *
 * Pass either a static `accessToken` or an `accessTokenProvider` that resolves
 * a fresh token for each request.
 */
export type ShopeeProviderConfig = {
  /** Shopee Open Platform partner ID. */
  partnerId: number;
  /** Shopee Open Platform partner key used for request signing. */
  partnerKey: string;
  /** Shop ID associated with the access token. */
  shopId: number;
  /** API base URL override. Defaults to `https://partner.shopeemobile.com`. */
  baseUrl?: string;
} & (
  | {
      /** Static Shopee access token. */
      accessToken: string;
      accessTokenProvider?: never;
    }
  | {
      accessToken?: never;
      /** Callback used to resolve the latest Shopee access token. */
      accessTokenProvider: AccessTokenProvider;
    }
);

/**
 * Values used to create a Shopee Open Platform v2 HMAC signature.
 */
export type ShopeeSignV2Input = {
  /** Shopee partner ID. */
  partnerId: number;
  /** Shopee partner key. */
  partnerKey: string;
  /** API path being signed, for example `/api/v2/product/search_item`. */
  path: string;
  /** Unix timestamp in seconds. */
  timestamp: number;
  /** Access token for protected endpoints. Omit for public auth endpoints. */
  accessToken?: string;
  /** Shop ID for shop-scoped protected endpoints. */
  shopId?: number;
};

/**
 * Shopee Open Platform provider using signed v2 API requests.
 */
export class ShopeeProvider implements ProductSearchProvider {
  /** Normalized source identifier used in results and errors. */
  readonly source = "shopee" as const;

  private readonly baseUrl: string;

  constructor(private readonly config: ShopeeProviderConfig) {
    this.baseUrl = config.baseUrl ?? "https://partner.shopeemobile.com";
  }

  /**
   * Search Shopee product items by brand, MPN, and title.
   */
  async search(input: ProductSearchInput): Promise<ProductOfferCandidate[]> {
    const itemName = [input.brand, input.mpn, input.title]
      .filter((value): value is string => Boolean(value?.trim()))
      .join(" ")
      .trim();

    if (!itemName) {
      throw new Error("Shopee search requires title, brand, or mpn");
    }

    const token = await this.resolveAccessToken();
    const path = "/api/v2/product/search_item";
    const url = this.buildSignedUrl(path, token);

    url.searchParams.set("item_name", itemName);
    url.searchParams.set("page_size", String(clampLimit(input.limit, 10, 100)));
    if (input.offset !== undefined) {
      url.searchParams.set("offset", String(Math.max(0, input.offset)));
    }

    const data = await fetchJson<ShopeeSearchResponse>(this.source, url);
    return (data.response?.item_list ?? data.item_list ?? [])
      .map(mapShopeeItem)
      .filter((item): item is ProductOfferCandidate => item !== null);
  }

  private async resolveAccessToken(): Promise<string> {
    if (this.config.accessTokenProvider) {
      return this.config.accessTokenProvider();
    }
    if (this.config.accessToken) {
      return this.config.accessToken;
    }
    throw new Error(
      "Shopee requires an access token — pass accessToken in config " +
        "or supply an accessTokenProvider.",
    );
  }

  private buildSignedUrl(path: string, token: string): URL {
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = signShopeeV2({
      partnerId: this.config.partnerId,
      partnerKey: this.config.partnerKey,
      path,
      timestamp,
      accessToken: token,
      shopId: this.config.shopId,
    });

    const url = new URL(path, this.baseUrl);
    url.searchParams.set("partner_id", String(this.config.partnerId));
    url.searchParams.set("timestamp", String(timestamp));
    url.searchParams.set("access_token", token);
    url.searchParams.set("shop_id", String(this.config.shopId));
    url.searchParams.set("sign", sign);

    return url;
  }
}

/**
 * Sign a Shopee Open Platform v2 request with HMAC-SHA256.
 */
export function signShopeeV2(input: ShopeeSignV2Input): string {
  const base =
    `${input.partnerId}` +
    input.path +
    `${input.timestamp}` +
    (input.accessToken ?? "") +
    (input.shopId === undefined ? "" : `${input.shopId}`);

  return crypto.createHmac("sha256", input.partnerKey).update(base).digest("hex");
}

function mapShopeeItem(item: ShopeeItem): ProductOfferCandidate | null {
  const externalId = item.item_id ?? item.itemid;
  const title = item.item_name ?? item.name;

  if (!externalId || !title) {
    return null;
  }

  const price = item.price_info?.[0]?.current_price ?? item.price;

  return {
    source: "shopee",
    externalId: String(externalId),
    title,
    price,
    currency: item.currency,
    imageUrl: item.image?.image_url_list?.[0],
    condition: item.item_status,
    raw: item,
  };
}
