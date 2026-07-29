import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildShopeeSearchQuery,
  detectShopeeBlock,
  normalizeShopeeApiPrice,
  normalizeShopeePrice,
  parseShopeeSearchBody,
  parseShopeeSearchHtml,
  parseShopeeSearchItemsJson,
  ShopeeScrapingSearchError,
} from "../providers/shopee-scraping.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(fixtureDir, "shopee-scraping.fixture.html"), "utf8");
const fixtureSearchItems = readFileSync(join(fixtureDir, "shopee-search-items.fixture.json"), "utf8");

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

  it("parseShopeeSearchItemsJson extracts priced offers from search_items XHR", () => {
    const url = new URL("https://shopee.com.br/search?keyword=cadeira");
    const offers = parseShopeeSearchItemsJson(fixtureSearchItems, url, 10);

    expect(offers).not.toBeNull();
    expect(offers).toHaveLength(2);
    expect(offers![0]).toMatchObject({
      source: "shopee",
      externalId: "123456.789012",
      title: "Cadeira Gamer Pro XYZ",
      price: 899.9,
      currency: "BRL",
      sellerName: "Loja XYZ",
      soldQuantity: 42,
    });
    expect(offers![0]!.url).toBe("https://shopee.com.br/product/123456/789012");
    expect(offers![0]!.imageUrl).toContain("br-11134207-test1");
    expect(offers![1]).toMatchObject({
      externalId: "111222.333444",
      price: 349.5,
      raw: expect.objectContaining({ sponsored: true, searchItems: true }),
    });
  });

  it("parseShopeeSearchItemsJson treats anti-crawler error codes as blocked", () => {
    const url = new URL("https://shopee.com.br/search?keyword=x");
    expect(() =>
      parseShopeeSearchItemsJson(
        JSON.stringify({ error: 90309999, error_msg: "Anti crawler", items: [] }),
        url,
        5,
      ),
    ).toThrow(ShopeeScrapingSearchError);
    try {
      parseShopeeSearchItemsJson(
        JSON.stringify({ error: 90309999, error_msg: "Anti crawler", items: [] }),
        url,
        5,
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ShopeeScrapingSearchError);
      expect((error as ShopeeScrapingSearchError).code).toBe("blocked");
    }
  });

  it("parseShopeeSearchItemsJson returns null for HTML bodies", () => {
    const url = new URL("https://shopee.com.br/search?keyword=cadeira");
    expect(parseShopeeSearchItemsJson(fixtureHtml, url, 10)).toBeNull();
  });

  it("parseShopeeSearchBody prefers search_items JSON over HTML", () => {
    const url = new URL("https://shopee.com.br/search?keyword=cadeira");
    const offers = parseShopeeSearchBody(fixtureSearchItems, url, 10);
    expect(offers[0]?.raw).toMatchObject({ searchItems: true });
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

  it("normalizeShopeeApiPrice converts 1e5 subunits", () => {
    expect(normalizeShopeeApiPrice(89990000)).toBe(899.9);
    expect(normalizeShopeeApiPrice(99.9)).toBe(99.9);
    expect(normalizeShopeeApiPrice(0)).toBeUndefined();
  });

  it("detects captcha and empty pages", () => {
    expect(detectShopeeBlock("Please complete the captcha".repeat(10))).toContain("block_page");
    expect(detectShopeeBlock("<html></html>")).toBe("empty_or_short_page");
    expect(detectShopeeBlock(fixtureHtml)).toBeNull();
  });
});
