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
 * Strip ERP dimension tokens (80G/M2, 1,60M, 500ml, etc.) so marketplaces can
 * match the generic product name when the full SKU-like title returns nothing.
 */
export function simplifySearchQuery(query: string): string | undefined {
  const simplified = query
    .replace(/\b\d+\s*g\s*\/\s*m\s*2\b/gi, " ")
    .replace(/\b\d+[,.]\d+m\b/gi, " ")
    .replace(/\b\d+[,.]?\d*\s*m(?:\s*2|²)?\b/gi, " ")
    .replace(/\b\d+[,.]?\d*\s*(?:cm|mm|kg|g|ml|l|un|und)\b/gi, " ")
    .replace(/\b\d+\s*x\s*\d+\s*(?:cm|mm|m)?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (simplified.length < 3 || simplified === query.trim()) return undefined;
  return simplified;
}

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

/** Ordered search attempts from most specific to broadest. */
export function listMarketplaceSearchAttempts(input: ProductSearchInput): string[] {
  const { primary, fallback } = buildMarketplaceSearchTerms(input);
  const attempts: string[] = [primary];

  if (fallback && !attempts.includes(fallback)) {
    attempts.push(fallback);
  }

  for (const candidate of [fallback ?? primary, primary]) {
    const simplified = simplifySearchQuery(candidate);
    if (simplified && !attempts.includes(simplified)) {
      attempts.push(simplified);
    }
  }

  return attempts;
}
