import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildShopeeSearchQuery,
  detectShopeeBlock,
  normalizeShopeePrice,
  parseShopeeSearchHtml,
} from "../providers/shopee-scraping.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(fixtureDir, "shopee-scraping.fixture.html"), "utf8");

describe("shopee-scraping", () => {
  it("buildShopeeSearchQuery combines searchable fields", () => {
    expect(
      buildShopeeSearchQuery({
        title: "Cadeira Gamer",
        brand: "XYZ",
        limit: 5,
      }),
    ).toBe("XYZ Cadeira Gamer");
  });

  it("buildShopeeSearchQuery throws when no searchable fields", () => {
    expect(() => buildShopeeSearchQuery({ limit: 5 })).toThrow();
  });

  it("parseShopeeSearchHtml extracts priced offers from product cards", () => {
    const url = new URL("https://shopee.com.br/search?keyword=cadeira");
    const offers = parseShopeeSearchHtml(fixtureHtml, url, 10);

    expect(offers.length).toBeGreaterThanOrEqual(2);
    expect(offers[0]).toMatchObject({
      source: "shopee",
      externalId: "123456.789012",
      title: expect.stringContaining("Cadeira Gamer"),
      price: 899.9,
      currency: "BRL",
    });
    expect(offers.some((o) => o.externalId === "111222.333444" && o.price === 349.5)).toBe(true);
  });

  it("normalizeShopeePrice parses Brazilian format", () => {
    expect(normalizeShopeePrice("R$ 1.234,56")).toBe(1234.56);
    expect(normalizeShopeePrice(99.9)).toBe(99.9);
    expect(normalizeShopeePrice("invalid")).toBeUndefined();
  });

  it("detects captcha and empty pages", () => {
    expect(detectShopeeBlock("Please complete the captcha".repeat(10))).toContain("block_page");
    expect(detectShopeeBlock("<html></html>")).toBe("empty_or_short_page");
    expect(detectShopeeBlock(fixtureHtml)).toBeNull();
  });
});
