import { searchAllProviders, type SearchAllProvidersResult } from "./search-all.js";
import { configureHttpTransport } from "./http.js";
import { configureProviderRateLimits, type ProviderRateLimitRpm } from "./rate-limiter.js";
import type {
  MarketplaceSource,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "./types.js";
import {
  MercadoLivreProvider,
  type MercadoLivreProviderConfig,
} from "./providers/mercado-livre.js";
import {
  MercadoLivreScrapingProvider,
  type MercadoLivreScrapingProviderConfig,
} from "./providers/mercado-livre-scraping.js";
import { MercadoLivreCompositeProvider } from "./providers/mercado-livre-composite.js";
import { AmazonSpApiProvider, type AmazonSpApiProviderConfig } from "./providers/amazon-sp-api.js";
import { AmazonScrapingProvider, type AmazonScrapingProviderConfig } from "./providers/amazon-scraping.js";
import { AmazonCompositeProvider } from "./providers/amazon-composite.js";
import { ShopeeProvider, type ShopeeProviderConfig } from "./providers/shopee.js";
import { ShopeeScrapingProvider, type ShopeeScrapingProviderConfig } from "./providers/shopee-scraping.js";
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
  /**
   * Mercado Livre OAuth API adapter.
   * When `mercadoLivreScraping` is also set, API enriches scraped offers.
   */
  mercadoLivre?: MercadoLivreProviderConfig;
  /** Mercado Livre browser scraping (preferred search when toggle is on). */
  mercadoLivreScraping?: MercadoLivreScrapingProviderConfig;
  /**
   * Amazon SP-API adapter configuration.
   * When `amazonScraping` is also set, SP-API enriches scraped priced offers.
   */
  amazon?: AmazonSpApiProviderConfig;
  /** Amazon browser scraping (priced offers). Prefer this when live prices are needed. */
  amazonScraping?: AmazonScrapingProviderConfig;
  /**
   * Shopee Open Platform adapter configuration.
   * Shop-scoped only — ignored when `shopeeScraping` is set (marketplace search).
   */
  shopee?: ShopeeProviderConfig;
  /**
   * Shopee browser scraping via Playwright interception of `/api/v4/search/search_items`.
   * Preferred over Open Platform when set, because OAuth search is own-shop only.
   */
  shopeeScraping?: ShopeeScrapingProviderConfig;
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
  search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<SearchAllProvidersResult> {
    return searchAllProviders(this.providers, input, control);
  }

  /**
   * Search only one configured provider.
   *
   * @throws Error when the requested provider was not configured.
   */
  async searchProvider(
    source: MarketplaceSource,
    input: ProductSearchInput,
    control: ProductSearchControl = {},
  ): Promise<ProductOfferCandidate[]> {
    return this.requireProvider(source).search(input, control);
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

  if (config.mercadoLivreScraping) {
    const scraping = new MercadoLivreScrapingProvider(config.mercadoLivreScraping);
    const api = config.mercadoLivre ? new MercadoLivreProvider(config.mercadoLivre) : undefined;
    providers.push(new MercadoLivreCompositeProvider({ scraping, api }));
  } else if (config.mercadoLivre) {
    providers.push(new MercadoLivreProvider(config.mercadoLivre));
  }

  if (config.amazonScraping) {
    const scraping = new AmazonScrapingProvider(config.amazonScraping);
    const api = config.amazon ? new AmazonSpApiProvider(config.amazon) : undefined;
    providers.push(new AmazonCompositeProvider({ scraping, api }));
  } else if (config.amazon) {
    providers.push(new AmazonSpApiProvider(config.amazon));
  }

  if (config.shopeeScraping) {
    providers.push(new ShopeeScrapingProvider(config.shopeeScraping));
  } else if (config.shopee) {
    providers.push(new ShopeeProvider(config.shopee));
  }

  if (config.googleShopping) {
    providers.push(new GoogleShoppingProvider(config.googleShopping));
  }

  return new ProspectPricesClient(providers);
}
