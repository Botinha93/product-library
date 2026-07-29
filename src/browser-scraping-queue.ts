let tail: Promise<unknown> = Promise.resolve();

/**
 * Run browser-based marketplace scrapers one at a time across the process.
 *
 * Amazon, Shopee, and Google Shopping share a single IP; serializing requests
 * reduces concurrent fingerprint pressure and makes rate limiting predictable.
 */
export function runBrowserScrapingExclusive<T>(
  fn: () => Promise<T>,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const run = tail.then(() => {
    // A caller can time out while waiting behind another browser scrape. Do not
    // execute that abandoned work later: it would consume the shared queue and
    // starve subsequent products without anyone awaiting its result.
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("browser_scrape_queue_aborted");
    }
    return fn();
  });
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * @deprecated Prefer {@link runBrowserScrapingExclusive}. Kept for callers that
 * already import the Google Shopping-specific name.
 */
export function runGoogleShoppingExclusive<T>(fn: () => Promise<T>, options?: { signal?: AbortSignal }): Promise<T> {
  return runBrowserScrapingExclusive(fn, options);
}
