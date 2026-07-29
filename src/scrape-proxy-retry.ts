export type ScrapeProxyHooks = {
  /** Blacklist the current proxy and acquire a new one before the next attempt. */
  onBlocked?: () => void | Promise<void>;
  /** How many proxy IPs to try when a marketplace returns captcha / block pages. */
  maxProxyRetriesOnBlock?: number;
};

/** True when a provider or browser collector signals anti-bot / captcha blocking. */
export function isBlockedScrapeError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "blocked") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /googleshopping:blocked|:blocked\b|block_page:/i.test(message);
}

/**
 * Run a scrape attempt and rotate proxy when the marketplace blocks the current IP.
 *
 * Retries up to `maxProxyRetriesOnBlock` times (default 3). Only the last failure
 * is rethrown so callers can open circuit breakers once per logical search.
 */
export async function withProxyRotationOnBlock<T>(
  hooks: ScrapeProxyHooks,
  run: () => Promise<T>,
): Promise<T> {
  const maxAttempts = Math.max(1, hooks.maxProxyRetriesOnBlock ?? 3);
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!isBlockedScrapeError(error)) {
        throw error;
      }
      lastError = error;
      if (attempt < maxAttempts - 1) {
        await hooks.onBlocked?.();
      }
    }
  }

  throw lastError;
}
