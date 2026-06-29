import { runGoogleShoppingExclusive } from "./google-shopping-queue.js";
import type { ProductOfferCandidate, ProductSearchInput, ProductSearchProvider } from "./types.js";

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
): Promise<ProductOfferCandidate[]> {
  if (provider.source === "googleshopping") {
    return runGoogleShoppingExclusive(() => provider.search(input));
  }
  return provider.search(input);
}

/**
 * Search all providers concurrently and collect partial failures.
 *
 * Google Shopping runs through a process-wide serial queue (concurrency=1).
 */
export async function searchAllProviders(
  providers: ProductSearchProvider[],
  input: ProductSearchInput,
): Promise<SearchAllProvidersResult> {
  const settled = await Promise.allSettled(
    providers.map((provider) => searchProvider(provider, input)),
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
