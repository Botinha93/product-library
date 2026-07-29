import { describe, expect, it } from "vitest";
import {
  buildMarketplaceSearchTerms,
  isLikelyGtin,
  listMarketplaceSearchAttempts,
  simplifySearchQuery,
} from "../search-terms.js";

describe("search-terms", () => {
  it("accepts only GTIN-shaped identifiers", () => {
    expect(isLikelyGtin("7891234567890")).toBe(true);
    expect(isLikelyGtin("12345678")).toBe(true);
    expect(isLikelyGtin("REF-4711")).toBe(false);
    expect(isLikelyGtin("1234567")).toBe(false);
    expect(isLikelyGtin(null)).toBe(false);
  });

  it("keeps the barcode and the text query in separate attempts", () => {
    expect(
      buildMarketplaceSearchTerms({
        ean: "7891234567890",
        gtin: "7891234567890",
        brand: "XYZ",
        title: "Cadeira Gamer Pro",
        limit: 5,
      }),
    ).toEqual({ primary: "7891234567890", fallback: "XYZ Cadeira Gamer Pro" });
  });

  it("prefers brand + MPN when there is no barcode", () => {
    expect(
      buildMarketplaceSearchTerms({ brand: "XYZ", mpn: "AB-12", title: "Cadeira Gamer", limit: 5 }),
    ).toEqual({ primary: "XYZ AB-12", fallback: "XYZ Cadeira Gamer" });
  });

  it("falls back to the title alone without extra attempts", () => {
    expect(buildMarketplaceSearchTerms({ title: "Cadeira Gamer", limit: 5 })).toEqual({
      primary: "Cadeira Gamer",
    });
  });

  it("throws when nothing is searchable", () => {
    expect(() => buildMarketplaceSearchTerms({ limit: 5 })).toThrow();
  });

  it("simplifySearchQuery strips ERP dimensions", () => {
    expect(simplifySearchQuery("PLASTICO CANELA EMBALAGEM 80G/M2 1,60M")).toBe(
      "PLASTICO CANELA EMBALAGEM",
    );
  });

  it("listMarketplaceSearchAttempts adds a simplified title fallback", () => {
    expect(
      listMarketplaceSearchAttempts({
        title: "PLASTICO CANELA EMBALAGEM 80G/M2 1,60M",
        limit: 5,
      }),
    ).toEqual(["PLASTICO CANELA EMBALAGEM 80G/M2 1,60M", "PLASTICO CANELA EMBALAGEM"]);
  });
});
