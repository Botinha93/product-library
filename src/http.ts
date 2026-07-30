import { acquireProviderRateLimit } from "./rate-limiter.js";
import { abortableDelay, throwIfAborted } from "./abort.js";
import { MarketplaceApiError, type MarketplaceSource } from "./types.js";

const RETRYABLE_STATUSES = new Set([429, 503]);

let maxRetries = 3;

export function configureHttpTransport(options: { maxRetries?: number } = {}): void {
  if (options.maxRetries !== undefined) {
    maxRetries = Math.max(1, options.maxRetries);
  }
}

function jitterMs(baseMs: number): number {
  return baseMs + Math.floor(Math.random() * baseMs * 0.25);
}

/**
 * Fetch with per-provider rate limiting and retry on 429/503 only.
 */
export async function fetchWithRetry(
  source: MarketplaceSource,
  url: URL | string,
  init?: RequestInit,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  await acquireProviderRateLimit(source, signal);

  let lastError: Error | null = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    throwIfAborted(signal);
    const response = await fetch(url, init);

    if (response.ok || !RETRYABLE_STATUSES.has(response.status) || attempt === maxRetries - 1) {
      return response;
    }

    const body = await response.text();
    lastError = new MarketplaceApiError(source, response.status, body);
    const backoffMs = jitterMs(500 * 2 ** attempt);
    await abortableDelay(backoffMs, signal);
    await acquireProviderRateLimit(source, signal);
  }

  throw lastError ?? new Error(`${source} fetch failed after retries`);
}

export async function fetchJson<T>(
  source: MarketplaceSource,
  url: URL,
  init?: RequestInit,
): Promise<T> {
  const response = await fetchWithRetry(source, url, init);

  if (!response.ok) {
    throw new MarketplaceApiError(source, response.status, await response.text());
  }

  return (await response.json()) as T;
}

export function clampLimit(limit: number | undefined, defaultLimit = 10, maxLimit = 50): number {
  if (limit === undefined) {
    return defaultLimit;
  }

  if (!Number.isFinite(limit)) {
    return defaultLimit;
  }

  return Math.max(1, Math.min(Math.floor(limit), maxLimit));
}
