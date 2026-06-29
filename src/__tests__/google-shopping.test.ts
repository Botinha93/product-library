import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSearchQuery,
  extractGoogleShoppingEvidence,
  normalizeGoogleShoppingPrice,
  detectGoogleShoppingBlock,
} from "../providers/google-shopping.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(fixtureDir, "google-shopping.fixture.html"), "utf8");

describe("google-shopping", () => {
  it("buildSearchQuery combines searchable fields", () => {
    expect(
      buildSearchQuery({
        title: "Cadeira Gamer",
        ean: "7891234567890",
        limit: 5,
      }),
    ).toBe("7891234567890 Cadeira Gamer");
  });

  it("buildSearchQuery throws when no searchable fields", () => {
    expect(() => buildSearchQuery({ limit: 5 })).toThrow();
  });

  it("extractGoogleShoppingEvidence extracts text and outbound links", () => {
    const url = new URL("https://www.google.com/search?tbm=shop&q=test");
    const evidence = extractGoogleShoppingEvidence(fixtureHtml, url);

    expect(evidence.text).toContain("Produto Teste");
    expect(evidence.text).toContain("R$ 1.234,56");
    expect(evidence.links.some((l) => l.url.includes("mercadolivre.com.br"))).toBe(true);
    expect(evidence.links.some((l) => l.url.includes("amazon.com.br"))).toBe(true);
  });

  it("normalizeGoogleShoppingPrice parses Brazilian format", () => {
    expect(normalizeGoogleShoppingPrice("R$ 1.234,56")).toBe(1234.56);
    expect(normalizeGoogleShoppingPrice(99.9)).toBe(99.9);
    expect(normalizeGoogleShoppingPrice("invalid")).toBeUndefined();
  });

  it("detects block, consent and empty pages before extraction", () => {
    expect(detectGoogleShoppingBlock("Our systems have detected unusual traffic".repeat(10))).toContain("block_page");
    expect(detectGoogleShoppingBlock("Before you continue to Google".repeat(10))).toContain("block_page");
    expect(detectGoogleShoppingBlock("<html></html>")).toBe("empty_or_short_page");
    expect(detectGoogleShoppingBlock(fixtureHtml)).toBeNull();
  });
});
