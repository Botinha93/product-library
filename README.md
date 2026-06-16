# Prospect Prices

TypeScript marketplace adapters for product and price prospecting in Brazil.

Implemented providers:

- Mercado Livre public search and item details via `api.mercadolibre.com`.
- Amazon SP-API Catalog Items search using Login with Amazon access token plus AWS SigV4 signing.
- Shopee Open Platform v2 request signing and product search.
- Google Shopping search-page scraping plus caller-supplied LLM extraction.

The normalized interface lives in `src/types.ts`:

```ts
export interface ProductSearchProvider {
  search(input: ProductSearchInput): Promise<ProductOfferCandidate[]>;
  getById?(id: string): Promise<ProductOfferCandidate | null>;
}
```

## Install

```bash
npm install
npm run typecheck
```

## Example

```ts
import {
  createProspectPrices,
  makeRefreshingTokenProvider,
} from "prospect-prices";

const client = createProspectPrices({
  mercadoLivre: {
    accessToken: mercadoLivreAccessToken,
  },
  amazon: {
    marketplaceId: "A2Q3Y263D00KWC",
    lwaAccessToken: amazonLwaAccessToken,
    awsAccessKeyId,
    awsSecretAccessKey,
  },
  shopee: {
    partnerId: shopeePartnerId,
    partnerKey: shopeePartnerKey,
    shopId: shopeeShopId,
    accessToken: shopeeAccessToken,
  },
  googleShopping: {
    extractor: async ({ prompt }) => {
      // Send prompt to your LLM and parse its JSON array response.
      // The provider validates/maps this into ProductOfferCandidate[].
      return [];
    },
  },
});

const { results, errors } = await client.search({
  title: "smartphone samsung",
  limit: 10,
});
```

You can also pass token provider functions instead of static access tokens:

```ts
const client = createProspectPrices({
  mercadoLivre: {
    tokenProvider: makeRefreshingTokenProvider(
      initialMercadoLivreTokens,
      (refreshToken) => mercadoLivreAuth.refreshAccessToken(refreshToken),
      { onRefresh: persistMercadoLivreTokens },
    ),
  },
});
```

## API Notes

Mercado Livre requires an OAuth access token for all requests — the official documentation states access tokens must be included in every call. Unauthenticated access to `/sites/MLB/search` returns 403. Obtain a token via the standard authorization-code flow (`https://api.mercadolibre.com/oauth/token`) and pass it as `accessToken`, or pass a `tokenProvider`.

Amazon SP-API is catalog-oriented, so results do not include live offer prices; the LWA token comes from Login with Amazon (`https://api.amazon.com/auth/o2/token`), which is OIDC-compatible. Pass either `lwaAccessToken` or `lwaTokenProvider`, plus AWS SigV4 credentials.

Shopee Open Platform uses standard OAuth 2.0 (not OIDC) with a 4-hour access token; refresh via `https://partner.shopeemobile.com/api/v2/auth/access_token/get`. Pass either `accessToken` or `accessTokenProvider`.

Google Shopping does not use an official marketplace API in this package. `GoogleShoppingProvider` fetches the Google Shopping results page (`tbm=shop`), extracts text and links as evidence, and passes that evidence to the configured `extractor`. The extractor can call any LLM, but must return an array with fields such as `title`, `price`, `currency`, `url`, `sellerName`, `imageUrl`, `condition`, and optional `confidence`. Google may block, throttle, or change markup at any time, so keep request volume low and handle provider errors.

Recommended matching order for an ERP workflow:

1. EAN/GTIN exact match.
2. Brand plus MPN/model match.
3. Known marketplace ID mapping.
4. Title similarity.
5. Manual review.
