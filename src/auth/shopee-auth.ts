import { expiresAtFromSeconds, type TokenSet } from "../auth.js";
import { signShopeeV2 } from "../providers/shopee.js";

const DEFAULT_BASE_URL = "https://partner.shopeemobile.com";

/**
 * Shopee Open Platform OAuth client credentials.
 */
export type ShopeeAuthConfig = {
  /** Shopee partner ID. */
  partnerId: number;
  /** Shopee partner key used for signing auth requests. */
  partnerKey: string;
  /** API base URL override. Defaults to `https://partner.shopeemobile.com`. */
  baseUrl?: string;
};

type ShopeeTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expire_in?: number;
  error?: string;
  message?: string;
};

/**
 * Minimal Shopee OAuth helper.
 *
 * Use this to generate consent URLs, exchange authorization codes, and refresh
 * Shopee access tokens. Persist returned token sets in your application.
 */
export class ShopeeAuthClient {
  private readonly baseUrl: string;

  constructor(private readonly config: ShopeeAuthConfig) {
    this.baseUrl = config.baseUrl ?? DEFAULT_BASE_URL;
  }

  /**
   * Returns the authorization URL to redirect a seller to for OAuth consent.
   * After granting access, Shopee redirects to redirectUri with `code` and
   * `shop_id` query parameters.
   *
   * The URL is signed using the public-endpoint base string
   * (partner_id + path + timestamp) — no access token or shop ID is needed.
   */
  getAuthorizationUrl(redirectUri: string): string {
    const path = "/api/v2/shop/auth_partner";
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = signShopeeV2({
      partnerId: this.config.partnerId,
      partnerKey: this.config.partnerKey,
      path,
      timestamp,
    });

    const url = new URL(path, this.baseUrl);
    url.searchParams.set("partner_id", String(this.config.partnerId));
    url.searchParams.set("timestamp", String(timestamp));
    url.searchParams.set("sign", sign);
    url.searchParams.set("redirect", redirectUri);
    return url.toString();
  }

  /**
   * Exchange an authorization code for tokens. shopId comes from the `shop_id`
   * query parameter Shopee appends to the redirect URI callback.
   * Access tokens expire in 4 hours.
   */
  async exchangeCode(code: string, shopId: number): Promise<TokenSet> {
    return this.postToken("/api/v2/auth/token/get", {
      code,
      partner_id: this.config.partnerId,
      shop_id: shopId,
    });
  }

  /**
   * Refresh an access token. shopId must match the shop the token belongs to.
   */
  async refreshAccessToken(refreshToken: string, shopId: number): Promise<TokenSet> {
    return this.postToken("/api/v2/auth/access_token/get", {
      refresh_token: refreshToken,
      partner_id: this.config.partnerId,
      shop_id: shopId,
    });
  }

  private async postToken(path: string, body: Record<string, unknown>): Promise<TokenSet> {
    const timestamp = Math.floor(Date.now() / 1000);
    const sign = signShopeeV2({
      partnerId: this.config.partnerId,
      partnerKey: this.config.partnerKey,
      path,
      timestamp,
    });

    const url = new URL(path, this.baseUrl);
    url.searchParams.set("partner_id", String(this.config.partnerId));
    url.searchParams.set("timestamp", String(timestamp));
    url.searchParams.set("sign", sign);

    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`Shopee token error ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as ShopeeTokenResponse;

    if (data.error || !data.access_token) {
      throw new Error(
        `Shopee token error: ${data.error ?? "no access_token"} — ${data.message ?? ""}`,
      );
    }

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: data.expire_in !== undefined ? expiresAtFromSeconds(data.expire_in) : undefined,
    };
  }
}
