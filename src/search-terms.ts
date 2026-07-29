import type { ProductSearchInput } from "./types.js";

/** Valid GTIN lengths: GTIN-8, UPC-12, EAN-13, GTIN-14. */
const GTIN_LENGTHS = new Set([8, 12, 13, 14]);

/**
 * True when the value looks like a real barcode rather than an internal
 * reference code. ERP `referencia` fields often hold SKU-like strings that
 * marketplaces cannot resolve, and searching them returns zero results.
 */
export function isLikelyGtin(value: string | undefined | null): boolean {
  if (!value) return false;
  const digits = value.trim();
  return /^\d+$/.test(digits) && GTIN_LENGTHS.has(digits.length);
}

export type MarketplaceSearchTerms = {
  /** Most selective term to try first. */
  primary: string;
  /** Broader text query used when the primary term returns nothing. */
  fallback?: string;
};

/**
 * Build marketplace search terms from a product input.
 *
 * Identifiers and free text are kept in separate attempts: concatenating a
 * barcode with the product title yields no matches on Amazon/ML/Shopee.
 */
export function buildMarketplaceSearchTerms(input: ProductSearchInput): MarketplaceSearchTerms {
  const title = input.title?.trim();
  const brand = input.brand?.trim();
  const mpn = input.mpn?.trim();
  const gtin = [input.gtin, input.ean].map((v) => v?.trim()).find((v) => isLikelyGtin(v));

  const textQuery =
    [brand, title].filter(Boolean).join(" ").trim() ||
    [brand, mpn].filter(Boolean).join(" ").trim() ||
    title ||
    mpn ||
    brand ||
    "";

  const primary = gtin ?? (brand && mpn ? `${brand} ${mpn}` : textQuery);

  if (!primary) {
    throw new Error("Marketplace search requires at least title, ean, gtin, brand, or mpn");
  }

  const fallback = textQuery && textQuery !== primary ? textQuery : undefined;
  return fallback ? { primary, fallback } : { primary };
}
