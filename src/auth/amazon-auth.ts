import { expiresAtFromSeconds, type TokenSet } from "../auth.js";

// LWA is an OIDC-compatible provider. Token endpoint is shared across regions.
const LWA_TOKEN_ENDPOINT = "https://api.amazon.com/auth/o2/token";

/**
 * Login with Amazon OAuth client credentials.
 */
export type AmazonLwaAuthConfig = {
  /** Login with Amazon client ID. */
  clientId: string;
  /** Login with Amazon client secret. */
  clientSecret: string;
};

type LwaTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
};

/**
 * Minimal Login with Amazon helper for SP-API authorization.
 *
 * Use this to create Seller Central consent URLs, exchange authorization codes,
 * and refresh LWA access tokens. Persist returned token sets in your app.
 */
export class AmazonLwaAuthClient {
  constructor(private readonly config: AmazonLwaAuthConfig) {}

  /**
   * Returns the Seller Central consent URL to redirect a seller to for
   * SP-API authorization. After granting access, Amazon redirects to
   * the registered redirect URI with a `spapi_oauth_code` parameter.
   *
   * sellerCentralHost defaults to amazon.com.br for the Brazil marketplace.
   */
  getSellerAuthorizationUrl(
    applicationId: string,
    options?: { state?: string; sellerCentralHost?: string },
  ): string {
    const host = options?.sellerCentralHost ?? "sellercentral.amazon.com.br";
    const url = new URL(`https://${host}/apps/authorize/consent`);
    url.searchParams.set("application_id", applicationId);
    url.searchParams.set("version", "beta");
    if (options?.state) {
      url.searchParams.set("state", options.state);
    }
    return url.toString();
  }

  /**
   * Exchange a spapi_oauth_code for tokens. LWA access tokens expire in 1 hour.
   */
  async exchangeCode(code: string, redirectUri: string): Promise<TokenSet> {
    return this.postToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
  }

  /**
   * Refresh an LWA access token using a previously issued refresh token.
   */
  async refreshAccessToken(refreshToken: string): Promise<TokenSet> {
    return this.postToken({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
  }

  private async postToken(params: Record<string, string>): Promise<TokenSet> {
    const response = await fetch(LWA_TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });

    if (!response.ok) {
      throw new Error(`Amazon LWA token error ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as LwaTokenResponse;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: expiresAtFromSeconds(data.expires_in),
    };
  }
}
