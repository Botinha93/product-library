/**
 * OAuth access token state used by marketplace auth clients and token providers.
 */
export type TokenSet = {
  /** Current access token to send to marketplace APIs. */
  accessToken: string;
  /** Refresh token, when the provider issued one. */
  refreshToken?: string;
  /** Absolute expiration time for the access token, when known. */
  expiresAt?: Date;
};

/**
 * Function that resolves the access token to use for a marketplace request.
 *
 * Use this when tokens are stored in your database or refreshed outside this
 * package. Providers call it immediately before making authenticated requests.
 */
export type AccessTokenProvider = () => Promise<string>;

/**
 * Convert an OAuth `expires_in` value in seconds into an absolute Date.
 */
export function expiresAtFromSeconds(expiresIn: number): Date {
  return new Date(Date.now() + expiresIn * 1000);
}

/**
 * Options for {@link makeRefreshingTokenProvider}.
 */
export type RefreshingTokenProviderOptions = {
  /** Seconds before expiration when the provider should refresh. Defaults to 60. */
  bufferSeconds?: number;
  /** Called after a successful refresh so callers can persist the new tokens. */
  onRefresh?: (tokenSet: TokenSet) => void | Promise<void>;
};

/**
 * Wraps a TokenSet and a refresh function into an AccessTokenProvider that
 * automatically refreshes before the token expires. Concurrent callers that
 * arrive while a refresh is in-flight all await the same request.
 *
 * Pass onRefresh to persist the new TokenSet (e.g. write to a database).
 */
export function makeRefreshingTokenProvider(
  initial: TokenSet,
  refresh: (refreshToken: string) => Promise<TokenSet>,
  options?: RefreshingTokenProviderOptions,
): AccessTokenProvider {
  let current = initial;
  let pendingRefresh: Promise<void> | null = null;

  return async (): Promise<string> => {
    const bufferMs = (options?.bufferSeconds ?? 60) * 1000;
    const isExpiring = current.expiresAt
      ? current.expiresAt.getTime() - Date.now() < bufferMs
      : false;

    if (isExpiring && current.refreshToken) {
      pendingRefresh ??= refresh(current.refreshToken).then(async (newSet) => {
        current = {
          ...newSet,
          refreshToken: newSet.refreshToken ?? current.refreshToken,
        };
        pendingRefresh = null;
        await options?.onRefresh?.(current);
      });
      await pendingRefresh;
    }

    return current.accessToken;
  };
}
