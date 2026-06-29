import { searchAllProviders, type SearchAllProvidersResult } from "./search-all.js";
import { configureHttpTransport } from "./http.js";
import { configureProviderRateLimits, type ProviderRateLimitRpm } from "./rate-limiter.js";
import type {
  MarketplaceSource,
  ProductOfferCandidate,
  ProductSearchInput,
  ProductSearchProvider,
} from "./types.js";
import {
  MercadoLivreProvider,
  type MercadoLivreProviderConfig,
} from "./providers/mercado-livre.js";
import { AmazonSpApiProvider, type AmazonSpApiProviderConfig } from "./providers/amazon-sp-api.js";
import { ShopeeProvider, type ShopeeProviderConfig } from "./providers/shopee.js";
import {
  GoogleShoppingProvider,
  type GoogleShoppingProviderConfig,
} from "./providers/google-shopping.js";

export type ProspectPricesConfig = {
  /**
   * Custom providers to include in searches.
   *
   * Use this for private marketplaces, test doubles, or adapters that are not
   * bundled with this package.
   */
  providers?: ProductSearchProvider[];
  /** Mercado Livre adapter configuration. Omit to disable this provider. */
  mercadoLivre?: MercadoLivreProviderConfig;
  /** Amazon SP-API adapter configuration. Omit to disable this provider. */
  amazon?: AmazonSpApiProviderConfig;
  /** Shopee Open Platform adapter configuration. Omit to disable this provider. */
  shopee?: ShopeeProviderConfig;
  /** Google Shopping scraper and LLM extractor configuration. Omit to disable it. */
  googleShopping?: GoogleShoppingProviderConfig;
  /** HTTP transport: rate limits and retry behavior for marketplace APIs. */
  httpTransport?: {
    rateLimitRpm?: ProviderRateLimitRpm;
    maxRetries?: number;
  };
};

/**
 * Importable client that coordinates one or more marketplace providers.
 *
 * Prefer constructing it with {@link createProspectPrices}. You can also
 * instantiate it directly when you already have provider instances.
 */
export class ProspectPricesClient {
  /** Providers used by this client, in the order they will be searched. */
  readonly providers: ProductSearchProvider[];

  constructor(providers: ProductSearchProvider[]) {
    this.providers = [...providers];
  }

  /**
   * Search every configured provider concurrently.
   *
   * Provider failures are returned in the `errors` array instead of rejecting
   * the entire search.
   */
  search(input: ProductSearchInput): Promise<SearchAllProvidersResult> {
    return searchAllProviders(this.providers, input);
  }

  /**
   * Search only one configured provider.
   *
   * @throws Error when the requested provider was not configured.
   */
  async searchProvider(
    source: MarketplaceSource,
    input: ProductSearchInput,
  ): Promise<ProductOfferCandidate[]> {
    return this.requireProvider(source).search(input);
  }

  /**
   * Fetch one item by provider-specific ID when that provider supports lookups.
   *
   * @throws Error when the provider is not configured or does not implement `getById`.
   */
  async getById(source: MarketplaceSource, id: string): Promise<ProductOfferCandidate | null> {
    const provider = this.requireProvider(source);
    if (!provider.getById) {
      throw new Error(`${source} provider does not support getById`);
    }

    return provider.getById(id);
  }

  /**
   * Return a configured provider instance without throwing when it is absent.
   */
  getProvider(source: MarketplaceSource): ProductSearchProvider | undefined {
    return this.providers.find((provider) => provider.source === source);
  }

  private requireProvider(source: MarketplaceSource): ProductSearchProvider {
    const provider = this.getProvider(source);
    if (!provider) {
      throw new Error(`${source} provider is not configured`);
    }

    return provider;
  }
}

/**
 * Create a Prospect Prices client from explicit library configuration.
 *
 * This function does not read environment variables. Pass credentials, token
 * providers, and LLM extractors from your application configuration layer.
 */
export function createProspectPrices(config: ProspectPricesConfig): ProspectPricesClient {
  configureHttpTransport({ maxRetries: config.httpTransport?.maxRetries });
  configureProviderRateLimits(config.httpTransport?.rateLimitRpm ?? {});

  const providers = [...(config.providers ?? [])];

  if (config.mercadoLivre) {
    providers.push(new MercadoLivreProvider(config.mercadoLivre));
  }
  if (config.amazon) {
    providers.push(new AmazonSpApiProvider(config.amazon));
  }
  if (config.shopee) {
    providers.push(new ShopeeProvider(config.shopee));
  }
  if (config.googleShopping) {
    providers.push(new GoogleShoppingProvider(config.googleShopping));
  }

  return new ProspectPricesClient(providers);
}
