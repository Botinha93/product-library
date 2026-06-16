import { expiresAtFromSeconds, type TokenSet } from "../auth.js";

const TOKEN_ENDPOINT = "https://api.mercadolibre.com/oauth/token";

// Country-specific authorization hosts keyed by Mercado Livre site ID.
const AUTH_HOSTS: Record<string, string> = {
  MLB: "auth.mercadolivre.com.br",
  MLA: "auth.mercadolibre.com.ar",
  MLM: "auth.mercadolibre.com.mx",
  MLC: "auth.mercadolibre.cl",
  MCO: "auth.mercadolibre.com.co",
  MLU: "auth.mercadolibre.com.uy",
  MLV: "auth.mercadolibre.com.ve",
  MPE: "auth.mercadolibre.com.pe",
  MEC: "auth.mercadolibre.com.ec",
  MBO: "auth.mercadolibre.com.bo",
  MLQ: "auth.mercadolibre.com.py",
  MRD: "auth.mercadolibre.com.do",
  MGT: "auth.mercadolibre.com.gt",
  MLH: "auth.mercadolibre.com.hn",
  MNI: "auth.mercadolibre.com.ni",
  MCR: "auth.mercadolibre.co.cr",
  MSV: "auth.mercadolibre.com.sv",
  MPA: "auth.mercadolibre.com.pa",
};

/**
 * OAuth client credentials for Mercado Livre.
 */
export type MercadoLivreAuthConfig = {
  /** Mercado Livre application client ID. */
  clientId: string;
  /** Mercado Livre application client secret. */
  clientSecret: string;
  /** Mercado Livre site ID used for the authorization host. Defaults to `MLB`. */
  siteId?: string;
};

type MercadoLivreTokenResponse = {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
};

/**
 * Minimal Mercado Livre OAuth helper.
 *
 * Use this to generate consent URLs, exchange authorization codes, and refresh
 * access tokens. Persist returned token sets in your application.
 */
export class MercadoLivreAuthClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly siteId: string;

  constructor(config: MercadoLivreAuthConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.siteId = config.siteId ?? "MLB";
  }

  /**
   * Returns the URL to redirect the user to for authorization.
   * The user logs in and grants access; Mercado Livre then redirects to
   * redirectUri with a `code` query parameter.
   */
  getAuthorizationUrl(redirectUri: string, state?: string): string {
    const authHost = AUTH_HOSTS[this.siteId] ?? "auth.mercadolibre.com.ar";
    const url = new URL(`https://${authHost}/authorization`);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    if (state) {
      url.searchParams.set("state", state);
    }
    return url.toString();
  }

  /**
   * Exchange a one-time authorization code (from the redirect callback) for tokens.
   * Access tokens expire in ~6 hours; use refreshAccessToken to renew.
   */
  async exchangeCode(code: string, redirectUri: string): Promise<TokenSet> {
    return this.postToken({
      grant_type: "authorization_code",
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      redirect_uri: redirectUri,
    });
  }

  /**
   * Refresh an access token using a previously issued refresh token.
   */
  async refreshAccessToken(refreshToken: string): Promise<TokenSet> {
    return this.postToken({
      grant_type: "refresh_token",
      client_id: this.clientId,
      client_secret: this.clientSecret,
      refresh_token: refreshToken,
    });
  }

  private async postToken(params: Record<string, string>): Promise<TokenSet> {
    const response = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });

    if (!response.ok) {
      throw new Error(`Mercado Livre token error ${response.status}: ${await response.text()}`);
    }

    const data = (await response.json()) as MercadoLivreTokenResponse;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: expiresAtFromSeconds(data.expires_in),
    };
  }
}
