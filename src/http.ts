import { MarketplaceApiError, type MarketplaceSource } from "./types.js";

export async function fetchJson<T>(
  source: MarketplaceSource,
  url: URL,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, init);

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
