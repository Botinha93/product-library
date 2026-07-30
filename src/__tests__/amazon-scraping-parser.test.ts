import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAmazonSearchQuery,
  buildAmazonSearchUrl,
  detectAmazonBlock,
  normalizeAmazonPrice,
  parseAmazonSearchHtml,
} from "../providers/amazon-scraping.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(fixtureDir, "amazon-scraping.fixture.html"), "utf8");

describe("amazon-scraping", () => {
  it("buildAmazonSearchQuery searches a valid EAN on its own", () => {
    expect(
      buildAmazonSearchQuery({
        title: "Cadeira Gamer",
        ean: "7891234567890",
        limit: 5,
      }),
    ).toBe("7891234567890");
  });

  it("buildAmazonSearchQuery ignores non-barcode references", () => {
    expect(
      buildAmazonSearchQuery({
        title: "Cadeira Gamer",
        ean: "REF-4711",
        limit: 5,
      }),
    ).toBe("Cadeira Gamer");
  });

  it("buildAmazonSearchQuery throws when no searchable fields", () => {
    expect(() => buildAmazonSearchQuery({ limit: 5 })).toThrow();
  });

  it("builds the canonical Amazon Brazil search URL", () => {
    expect(buildAmazonSearchUrl("CARPETE EVENTOS DECOFIX PRETO 13").toString()).toBe(
      "https://www.amazon.com.br/s?k=CARPETE+EVENTOS+DECOFIX+PRETO+13",
    );
  });

  it("parseAmazonSearchHtml extracts priced offers from search cards", () => {
    const url = new URL("https://www.amazon.com.br/s?k=cadeira");
    const offers = parseAmazonSearchHtml(fixtureHtml, url, 10);

    expect(offers).toHaveLength(2);
    expect(offers[0]).toMatchObject({
      source: "amazon",
      externalId: "B0TESTASIN1",
      title: "Cadeira Gamer Pro XYZ",
      price: 1299.9,
      currency: "BRL",
    });
    expect(offers[0]!.url).toContain("B0TESTASIN1");
    expect(offers[0]!.imageUrl).toContain("test1.jpg");
    expect(offers[1]).toMatchObject({
      externalId: "B0TESTASIN2",
      price: 459,
    });
  });

  it("normalizeAmazonPrice parses Brazilian format", () => {
    expect(normalizeAmazonPrice("R$ 1.234,56")).toBe(1234.56);
    expect(normalizeAmazonPrice(99.9)).toBe(99.9);
    expect(normalizeAmazonPrice("invalid")).toBeUndefined();
  });

  it("detects captcha and empty pages", () => {
    expect(detectAmazonBlock("Enter the characters you see below".repeat(10))).toContain("block_page");
    expect(detectAmazonBlock("Sorry, we just need to make sure you're not a robot".repeat(5))).toContain(
      "block_page",
    );
    expect(detectAmazonBlock("<html></html>")).toBe("empty_or_short_page");
    expect(detectAmazonBlock(fixtureHtml)).toBeNull();
  });
});
