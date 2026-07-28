let tail: Promise<unknown> = Promise.resolve();

/**
 * Run browser-based marketplace scrapers one at a time across the process.
 *
 * Amazon, Shopee, and Google Shopping share a single IP; serializing requests
 * reduces concurrent fingerprint pressure and makes rate limiting predictable.
 */
export function runBrowserScrapingExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(() => fn());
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
export function runGoogleShoppingExclusive<T>(fn: () => Promise<T>): Promise<T> {
  return runBrowserScrapingExclusive(fn);
}
