import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMercadoLivreSearchQuery,
  buildMercadoLivreSearchUrl,
  detectMercadoLivreBlock,
  normalizeMercadoLivrePrice,
  parseMercadoLivreSearchHtml,
  toListaSlug,
} from "../providers/mercado-livre-scraping.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const fixtureHtml = readFileSync(join(fixtureDir, "mercado-livre-scraping.fixture.html"), "utf8");

describe("mercado-livre-scraping", () => {
  it("buildMercadoLivreSearchQuery searches a valid EAN on its own", () => {
    expect(
      buildMercadoLivreSearchQuery({
        title: "Cadeira Gamer",
        ean: "7891234567890",
        limit: 5,
      }),
    ).toBe("7891234567890");
  });

  it("buildMercadoLivreSearchQuery ignores non-barcode references", () => {
    expect(
      buildMercadoLivreSearchQuery({
        title: "Cadeira Gamer",
        ean: "REF-4711",
        limit: 5,
      }),
    ).toBe("Cadeira Gamer");
  });

  it("buildMercadoLivreSearchQuery throws when no searchable fields", () => {
    expect(() => buildMercadoLivreSearchQuery({ limit: 5 })).toThrow();
  });

  it("toListaSlug converts query to lista path segment", () => {
    expect(toListaSlug("Cadeira Gamer Pro")).toBe("cadeira-gamer-pro");
  });

  it("builds the canonical lista search URL", () => {
    expect(buildMercadoLivreSearchUrl("Carpet Preto").toString()).toBe(
      "https://lista.mercadolivre.com.br/carpet-preto",
    );
  });

  it("parseMercadoLivreSearchHtml extracts priced offers from search cards", () => {
    const url = new URL("https://lista.mercadolivre.com.br/cadeira-gamer");
    const offers = parseMercadoLivreSearchHtml(fixtureHtml, url, 10);

    expect(offers).toHaveLength(2);
    expect(offers[0]).toMatchObject({
      source: "mercadolivre",
      externalId: "MLB1234567890",
      title: "Cadeira Gamer Pro XYZ",
      price: 1299.9,
      currency: "BRL",
    });
    expect(offers[0]!.sellerName).toContain("XYZ");
    expect(offers[1]).toMatchObject({
      externalId: "MLB987654321",
      price: 459,
    });
  });

  it("normalizeMercadoLivrePrice parses Brazilian format", () => {
    expect(normalizeMercadoLivrePrice("R$ 1.234,56")).toBe(1234.56);
    expect(normalizeMercadoLivrePrice(99.9)).toBe(99.9);
    expect(normalizeMercadoLivrePrice("invalid")).toBeUndefined();
  });

  it("detects captcha and empty pages", () => {
    expect(detectMercadoLivreBlock("Please complete the captcha".repeat(10))).toContain("block_page");
    expect(detectMercadoLivreBlock("<html></html>")).toBe("empty_or_short_page");
    expect(detectMercadoLivreBlock(fixtureHtml)).toBeNull();
  });
});
