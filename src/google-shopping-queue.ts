let tail: Promise<unknown> = Promise.resolve();

/**
 * Run Google Shopping requests one at a time across the process.
 */
export function runGoogleShoppingExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = tail.then(() => fn());
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
