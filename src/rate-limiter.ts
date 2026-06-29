import type { MarketplaceSource } from "./types.js";

/**
 * Token-bucket rate limiter for a single marketplace provider.
 */
export class TokenBucketRateLimiter {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = Date.now();
  }

  async acquire(): Promise<void> {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return;
    }

    const deficit = 1 - this.tokens;
    const waitMs = Math.ceil(deficit / this.refillPerMs);
    await sleep(waitMs);
    this.refill();
    this.tokens = Math.max(0, this.tokens - 1);
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefillMs;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillMs = now;
  }
}

export type ProviderRateLimitRpm = Partial<Record<MarketplaceSource, number>>;

const DEFAULT_RPM: Record<MarketplaceSource, number> = {
  mercadolivre: 60,
  amazon: 30,
  shopee: 60,
  googleshopping: 10,
};

const buckets = new Map<MarketplaceSource, TokenBucketRateLimiter>();

export function configureProviderRateLimits(rpm: ProviderRateLimitRpm): void {
  buckets.clear();
  for (const source of Object.keys(DEFAULT_RPM) as MarketplaceSource[]) {
    const limit = rpm[source] ?? DEFAULT_RPM[source];
    if (limit > 0) {
      buckets.set(source, new TokenBucketRateLimiter(limit, limit / 60_000));
    }
  }
}

export async function acquireProviderRateLimit(source: MarketplaceSource): Promise<void> {
  const bucket = buckets.get(source);
  if (bucket) {
    await bucket.acquire();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
