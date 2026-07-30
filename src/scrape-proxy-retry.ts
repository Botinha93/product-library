import { throwIfAborted } from "./abort.js";

export type ScrapeProxyHooks = {
  /** Called when the marketplace returns a captcha / block page for the current IP. */
  onProviderBlock?: () => void | Promise<void>;
  /** Called when the proxy connection / tunnel fails. */
  onConnectionFailure?: () => void | Promise<void>;
  /** Called after a scrape attempt succeeds (non-block result) for the current proxy. */
  onScrapeSuccess?: () => void | Promise<void>;
  /**
   * @deprecated Prefer {@link onProviderBlock}. Still invoked for block errors for older callers.
   */
  onBlocked?: () => void | Promise<void>;
  /** How many proxy IPs to try when a scrape fails due to blocks or proxy errors. */
  maxProxyRetriesOnBlock?: number;
};

/** Thrown when free-proxy mode requires a proxy but the pool has none available. */
export class ProxyUnavailableError extends Error {
  readonly code = "proxy_unavailable" as const;

  constructor(message = "No healthy free proxy available") {
    super(message);
    this.name = "ProxyUnavailableError";
  }
}

/** True when a provider or browser collector signals anti-bot / captcha blocking. */
export function isBlockedScrapeError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "blocked") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /googleshopping:blocked|:blocked\b|block_page:/i.test(message);
}

/** True when the current proxy cannot complete the scrape (connection / tunnel failures). */
export function isProxyScrapeError(error: unknown): boolean {
  if (error instanceof ProxyUnavailableError) return true;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (code === "proxy_unavailable") return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE|ECONNRESET|ETIMEDOUT|net::ERR_|proxy_unavailable|No healthy free proxy/i.test(
    message,
  );
}

/** Block pages and dead proxies — rotate IP and retry without aborting the product job. */
export function isRetriableScrapeError(error: unknown): boolean {
  return isBlockedScrapeError(error) || isProxyScrapeError(error);
}

/**
 * Run a scrape attempt and rotate proxy when the marketplace blocks the current IP
 * or the proxy connection fails.
 *
 * Retries up to `maxProxyRetriesOnBlock` times (default 5). Only the last failure
 * is rethrown so callers can record a per-provider miss without dead-ending the job.
 */
export async function withProxyRotationOnBlock<T>(
  hooks: ScrapeProxyHooks,
  run: () => Promise<T>,
  control: { signal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, hooks.maxProxyRetriesOnBlock ?? 5);
  let lastError: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    throwIfAborted(control.signal);
    try {
      const result = await run();
      await hooks.onScrapeSuccess?.();
      return result;
    } catch (error) {
      if (!isRetriableScrapeError(error)) {
        throw error;
      }
      lastError = error;
      throwIfAborted(control.signal);
      if (attempt < maxAttempts - 1) {
        if (isBlockedScrapeError(error)) {
          await (hooks.onProviderBlock ?? hooks.onBlocked)?.();
        } else {
          await hooks.onConnectionFailure?.();
          // Fall back to legacy onBlocked when only that hook is wired.
          if (!hooks.onConnectionFailure) {
            await hooks.onBlocked?.();
          }
        }
      }
    }
  }

  throw lastError;
}
