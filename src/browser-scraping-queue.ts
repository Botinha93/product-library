/**
 * Serialization key for browser scrapes. Requests sharing a key run one at a
 * time; different keys run concurrently up to the configured global cap.
 */
export type BrowserScrapeSite = string;

export type BrowserScrapingQueueOptions = {
  signal?: AbortSignal;
  /** Defaults to a shared key, which reproduces the old fully-serial behaviour. */
  site?: BrowserScrapeSite;
  /** Invoked once the request leaves the queue, with how long it waited. */
  onDequeued?: (waitMs: number) => void;
};

const DEFAULT_CONCURRENCY = 4;

let concurrencyLimit = DEFAULT_CONCURRENCY;
let activeCount = 0;
const pendingSlots: Array<() => void> = [];
const tails = new Map<BrowserScrapeSite, Promise<unknown>>();

/** Global cap on simultaneous browser scrapes across all sites. */
export function configureBrowserScrapingQueue(options: { concurrency?: number } = {}): void {
  if (options.concurrency && options.concurrency > 0) {
    concurrencyLimit = Math.floor(options.concurrency);
    drainSlots();
  }
}

function drainSlots(): void {
  while (activeCount < concurrencyLimit && pendingSlots.length > 0) {
    const grant = pendingSlots.shift()!;
    activeCount += 1;
    grant();
  }
}

async function acquireSlot(): Promise<() => void> {
  if (activeCount < concurrencyLimit) {
    activeCount += 1;
  } else {
    await new Promise<void>((resolve) => pendingSlots.push(resolve));
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCount -= 1;
    drainSlots();
  };
}

/**
 * Run a browser-based marketplace scrape, serialized per site.
 *
 * Requests to the same site are queued so concurrent fingerprint pressure on one
 * marketplace stays predictable. Requests to *different* sites run in parallel:
 * a slow Google Shopping scrape must not gate Amazon, Shopee, or Mercado Livre.
 * A global concurrency cap bounds how many Chromium sessions exist at once.
 */
export function runBrowserScrapingExclusive<T>(
  fn: () => Promise<T>,
  options: BrowserScrapingQueueOptions = {},
): Promise<T> {
  const site = options.site ?? "shared";
  const queuedAt = Date.now();
  const previous = tails.get(site) ?? Promise.resolve();

  const run = previous.then(async () => {
    // A caller can be cancelled while waiting behind another scrape of the same
    // site. Do not execute abandoned work later: nobody awaits its result and it
    // would delay the next product.
    throwIfAbandoned(options.signal);
    const release = await acquireSlot();
    try {
      throwIfAbandoned(options.signal);
      options.onDequeued?.(Date.now() - queuedAt);
      return await fn();
    } finally {
      release();
    }
  });

  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  tails.set(site, tail);
  // Drop the entry once the site goes idle so the map cannot grow unbounded.
  void tail.then(() => {
    if (tails.get(site) === tail) tails.delete(site);
  });
  return run;
}

function throwIfAbandoned(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("browser_scrape_queue_aborted");
  }
}

/** Reset queue state — tests only. */
export function resetBrowserScrapingQueueForTests(): void {
  concurrencyLimit = DEFAULT_CONCURRENCY;
  activeCount = 0;
  pendingSlots.length = 0;
  tails.clear();
}

/**
 * @deprecated Prefer {@link runBrowserScrapingExclusive} with an explicit `site`.
 * Kept for callers that already import the Google Shopping-specific name.
 */
export function runGoogleShoppingExclusive<T>(
  fn: () => Promise<T>,
  options?: BrowserScrapingQueueOptions,
): Promise<T> {
  return runBrowserScrapingExclusive(fn, { site: "googleshopping", ...options });
}
