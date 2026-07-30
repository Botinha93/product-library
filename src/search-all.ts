import { runBrowserScrapingExclusive } from "./browser-scraping-queue.js";
import type { ProductOfferCandidate, ProductSearchControl, ProductSearchInput, ProductSearchProvider } from "./types.js";

/**
 * Result of searching multiple providers concurrently.
 */
export type SearchAllProvidersResult = {
  /** All successful provider results, concatenated in provider order. */
  results: ProductOfferCandidate[];
  /** Provider failures captured without rejecting the whole aggregate search. */
  errors: Array<{
    /** Provider source that failed. */
    source: ProductSearchProvider["source"];
    /** Error thrown by that provider. */
    error: Error;
  }>;
};

async function searchProvider(
  provider: ProductSearchProvider,
  input: ProductSearchInput,
  control: ProductSearchControl,
): Promise<ProductOfferCandidate[]> {
  // Browser work is serialized per site, not per process, and the decision comes
  // from the provider's own capability flag rather than a hardcoded source name.
  if (provider.usesBrowser) {
    return runBrowserScrapingExclusive(() => provider.search(input, control), {
      signal: control.signal,
      site: provider.source,
    });
  }
  return provider.search(input, control);
}

/**
 * Search all providers concurrently and collect partial failures.
 *
 * Browser-backed providers are serialized per marketplace; different marketplaces
 * run in parallel up to the configured global browser concurrency.
 */
export async function searchAllProviders(
  providers: ProductSearchProvider[],
  input: ProductSearchInput,
  control: ProductSearchControl = {},
): Promise<SearchAllProvidersResult> {
  const settled = await Promise.allSettled(
    providers.map((provider) => searchProvider(provider, input, control)),
  );
  const results: ProductOfferCandidate[] = [];
  const errors: SearchAllProvidersResult["errors"] = [];

  settled.forEach((result, index) => {
    const provider = providers[index];
    if (!provider) {
      return;
    }

    if (result.status === "fulfilled") {
      results.push(...result.value);
      return;
    }

    errors.push({
      source: provider.source,
      error: result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
    });
  });

  return { results, errors };
}
