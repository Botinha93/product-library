import crypto from "node:crypto";
import { clampLimit, fetchJson } from "../http.js";
import type { AccessTokenProvider } from "../auth.js";
import type {
  EmptySearchDetail,
  ProductOfferCandidate,
  ProductSearchControl,
  ProductSearchInput,
  ProductSearchProvider,
} from "../types.js";

type AmazonCatalogResponse = {
  items?: AmazonCatalogItem[];
};

type AmazonCatalogItem = {
  asin: string;
  summaries?: Array<{
    itemName?: string;
    brandName?: string;
    manufacturer?: string;
  }>;
  images?: Array<{
    images?: Array<{
      link?: string;
    }>;
  }>;
};

/**
 * Configuration for the Amazon Selling Partner API catalog provider.
 *
 * Pass either a static LWA token or a token provider, plus AWS credentials used
 * to SigV4-sign SP-API requests.
 */
export type AmazonSpApiProviderConfig = {
  /** Amazon marketplace ID. Brazil is `A2Q3Y263D00KWC`. */
  marketplaceId: string;
  /** AWS access key ID used for SigV4 signing. */
  awsAccessKeyId: string;
  /** AWS secret access key used for SigV4 signing. */
  awsSecretAccessKey: string;
  /** Optional AWS session token for temporary credentials. */
  awsSessionToken?: string;
  /** AWS region for SP-API signing. Defaults to `us-east-1`. */
  region?: string;
  /** SP-API endpoint override. Defaults to the North America endpoint. */
  endpoint?: string;
} & (
  | {
      /** Login with Amazon access token. */
      lwaAccessToken: string;
      lwaTokenProvider?: never;
    }
  | {
      lwaAccessToken?: never;
      /** Callback used to resolve the latest Login with Amazon access token. */
      lwaTokenProvider: AccessTokenProvider;
    }
);

/**
 * Amazon SP-API Catalog Items provider.
 *
 * Amazon catalog search generally returns product metadata and images, not live
 * marketplace offer prices.
 */
export class AmazonSpApiProvider implements ProductSearchProvider {
  /** Normalized source identifier used in results and errors. */
  readonly source = "amazon" as const;
  /** Official HTTP API — no browser, so it never enters the browser queue. */
  readonly usesBrowser = false;

  private readonly region: string;
  private readonly endpoint: string;

  constructor(private readonly config: AmazonSpApiProviderConfig) {
    this.region = config.region ?? "us-east-1";
    this.endpoint = config.endpoint ?? "https://sellingpartnerapi-na.amazon.com";
  }

  /**
   * Search Amazon catalog items by EAN/GTIN or keyword fields.
   */
  async search(input: ProductSearchInput, control: ProductSearchControl = {}): Promise<ProductOfferCandidate[]> {
    const lwaAccessToken = await this.resolveLwaToken();
    const url = new URL("/catalog/2022-04-01/items", this.endpoint);

    url.searchParams.set("marketplaceIds", this.config.marketplaceId);
    url.searchParams.set("includedData", "summaries,images,identifiers,attributes");
    url.searchParams.set("pageSize", String(clampLimit(input.limit, 10, 20)));

    const identifier = input.ean ?? input.gtin;
    if (identifier) {
      url.searchParams.set("identifiers", identifier);
      url.searchParams.set("identifiersType", input.gtin ? "GTIN" : "EAN");
    } else {
      const keywords = [input.brand, input.mpn, input.title]
        .filter((value): value is string => Boolean(value?.trim()))
        .join(" ")
        .trim();

      if (!keywords) {
        throw new Error("Amazon SP-API search requires ean, gtin, title, brand, or mpn");
      }

      url.searchParams.set("keywords", keywords);
    }

    const headers = signAmazonSpApiRequest({
      method: "GET",
      url,
      lwaAccessToken,
      awsAccessKeyId: this.config.awsAccessKeyId,
      awsSecretAccessKey: this.config.awsSecretAccessKey,
      awsSessionToken: this.config.awsSessionToken,
      region: this.region,
      service: "execute-api",
    });

    const data = await fetchJson<AmazonCatalogResponse>(this.source, url, {
      method: "GET",
      headers,
      signal: control.signal,
    });

    const offers = (data.items ?? []).map(mapAmazonCatalogItem);
    control.onOffers?.(offers);
    return offers;
  }

  private async resolveLwaToken(): Promise<string> {
    if (this.config.lwaTokenProvider) {
      return this.config.lwaTokenProvider();
    }
    if (this.config.lwaAccessToken) {
      return this.config.lwaAccessToken;
    }
    throw new Error(
      "Amazon SP-API requires an LWA access token — pass lwaAccessToken in config " +
        "or supply a lwaTokenProvider.",
    );
  }
}

/**
 * Input required to sign a single Amazon SP-API GET request with AWS SigV4.
 */
export type SignAmazonSpApiRequestInput = {
  /** HTTP method. Only GET is currently supported by the helper. */
  method: "GET";
  /** Fully built request URL including query parameters. */
  url: URL;
  /** Login with Amazon access token. */
  lwaAccessToken: string;
  /** AWS access key ID. */
  awsAccessKeyId: string;
  /** AWS secret access key. */
  awsSecretAccessKey: string;
  /** Optional session token for temporary AWS credentials. */
  awsSessionToken?: string;
  /** AWS signing region. */
  region: string;
  /** AWS service name. For SP-API this is `execute-api`. */
  service: "execute-api";
};

/**
 * Create AWS SigV4 headers for an Amazon SP-API GET request.
 *
 * This is exported for tests and advanced callers that need to sign compatible
 * SP-API requests outside the bundled provider.
 */
export function signAmazonSpApiRequest(input: SignAmazonSpApiRequestInput): Record<string, string> {
  const now = new Date();
  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = input.url.pathname;
  const canonicalQueryString = canonicalizeSearchParams(input.url.searchParams);

  const headers: Record<string, string> = {
    host: input.url.host,
    "x-amz-access-token": input.lwaAccessToken,
    "x-amz-date": amzDate,
  };

  if (input.awsSessionToken) {
    headers["x-amz-security-token"] = input.awsSessionToken;
  }

  const sortedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((key) => `${key}:${normalizeHeaderValue(headers[key] ?? "")}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");
  const payloadHash = sha256Hex("");
  const canonicalRequest = [
    input.method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = getSignatureKey(
    input.awsSecretAccessKey,
    dateStamp,
    input.region,
    input.service,
  );
  const signature = hmacHex(signingKey, stringToSign);

  return {
    ...headers,
    authorization: [
      `AWS4-HMAC-SHA256 Credential=${input.awsAccessKeyId}/${credentialScope}`,
      `SignedHeaders=${signedHeaders}`,
      `Signature=${signature}`,
    ].join(", "),
  };
}

function mapAmazonCatalogItem(item: AmazonCatalogItem): ProductOfferCandidate {
  const summary = item.summaries?.[0];

  return {
    source: "amazon",
    externalId: item.asin,
    title: summary?.itemName ?? item.asin,
    imageUrl: item.images?.[0]?.images?.[0]?.link,
    raw: item,
  };
}

function canonicalizeSearchParams(params: URLSearchParams): string {
  return [...params.entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      const keyCompare = leftKey.localeCompare(rightKey);
      return keyCompare === 0 ? leftValue.localeCompare(rightValue) : keyCompare;
    })
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join("&");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function toAmzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: crypto.BinaryLike | crypto.KeyObject, value: string): Buffer {
  return crypto.createHmac("sha256", key).update(value, "utf8").digest();
}

function hmacHex(key: crypto.BinaryLike | crypto.KeyObject, value: string): string {
  return crypto.createHmac("sha256", key).update(value, "utf8").digest("hex");
}

function getSignatureKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
  const dateKey = hmac(`AWS4${secretKey}`, dateStamp);
  const dateRegionKey = hmac(dateKey, region);
  const dateRegionServiceKey = hmac(dateRegionKey, service);
  return hmac(dateRegionServiceKey, "aws4_request");
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
