import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { GoogleShoppingProvider } from "../providers/google-shopping.js";
import { AmazonScrapingProvider } from "../providers/amazon-scraping.js";
import type { EmptySearchDetail, ProductOfferCandidate } from "../types.js";

const fixtureDir = dirname(fileURLToPath(import.meta.url));
const googleHtml = readFileSync(join(fixtureDir, "google-shopping.fixture.html"), "utf8");

/**
 * A scrape that loads fine and matches nothing is a search-quality signal, not a
 * failure. Reporting it as an error made a bad query indistinguishable from an IP
 * block and kept the product queued for re-prospecting on every cycle.
 */
describe("empty results are reported, not thrown", () => {
  it("Google Shopping reports an empty extraction instead of throwing llm_empty", async () => {
    const empty: EmptySearchDetail[] = [];
    const provider = new GoogleShoppingProvider({
      extractor: async () => [],
      htmlProvider: async () => googleHtml,
      minDelayMs: 0,
      maxDelayMs: 0,
    });

    const offers = await provider.search(
      { title: "Produto Teste", limit: 5 },
      { onEmpty: (detail) => empty.push(detail) },
    );

    expect(offers).toEqual([]);
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({
      source: "googleshopping",
      reason: "extractor_returned_nothing",
    });
    // The query and evidence size go with it so the search can be fixed.
    expect(empty[0]?.query).toContain("Produto Teste");
    expect(empty[0]?.evidenceChars).toBeGreaterThan(0);
  });

  it("Google Shopping reports offers through onOffers as well as returning them", async () => {
    const streamed: ProductOfferCandidate[] = [];
    const provider = new GoogleShoppingProvider({
      extractor: async () => [{ title: "Produto Teste", price: "R$ 10,00" }],
      htmlProvider: async () => googleHtml,
      minDelayMs: 0,
      maxDelayMs: 0,
    });

    const offers = await provider.search(
      { title: "Produto Teste", limit: 5 },
      { onOffers: (batch) => streamed.push(...batch) },
    );

    expect(offers).toHaveLength(1);
    expect(streamed).toHaveLength(1);
  });

  it("Google Shopping reports all-rejected extractions distinctly", async () => {
    const empty: EmptySearchDetail[] = [];
    const provider = new GoogleShoppingProvider({
      // A title-less item is dropped by the mapper.
      extractor: async () => [{ title: "   " }],
      htmlProvider: async () => googleHtml,
      minDelayMs: 0,
      maxDelayMs: 0,
    });

    const offers = await provider.search(
      { title: "Produto Teste", limit: 5 },
      { onEmpty: (detail) => empty.push(detail) },
    );

    expect(offers).toEqual([]);
    expect(empty[0]?.reason).toBe("all_offers_rejected");
  });

  it("Amazon reports no_results_on_page with every attempted query", async () => {
    const empty: EmptySearchDetail[] = [];
    // A valid but result-free Amazon page: long enough not to look like a block.
    const barrenPage = `<html><body><div class="s-main-slot">${"<span>nada</span>".repeat(40)}</div></body></html>`;
    const provider = new AmazonScrapingProvider({
      pageCollector: vi.fn(async () => barrenPage),
      minDelayMs: 0,
      maxDelayMs: 0,
    });

    const offers = await provider.search(
      { title: "PLASTICO CANELA EMBALAGEM 80G/M2 1,40M", limit: 5 },
      { onEmpty: (detail) => empty.push(detail) },
    );

    expect(offers).toEqual([]);
    expect(empty).toHaveLength(1);
    expect(empty[0]).toMatchObject({ source: "amazon", reason: "no_results_on_page" });
    expect(empty[0]?.attempts.length).toBeGreaterThan(0);
    expect(empty[0]?.url).toContain("amazon.com.br");
  });

  it("Amazon keeps offers found by an earlier query variant", async () => {
    const streamed: ProductOfferCandidate[] = [];
    const barrenPage = `<html><body><div class="s-main-slot">${"<span>nada</span>".repeat(40)}</div></body></html>`;
    const pageWithOffer = readFileSync(join(fixtureDir, "amazon-scraping.fixture.html"), "utf8");
    let call = 0;
    const provider = new AmazonScrapingProvider({
      pageCollector: vi.fn(async () => {
        call += 1;
        // First query variant hits, so the second is never needed.
        return call === 1 ? pageWithOffer : barrenPage;
      }),
      minDelayMs: 0,
      maxDelayMs: 0,
    });

    const offers = await provider.search(
      { title: "Produto com resultado", limit: 5 },
      { onOffers: (batch) => streamed.push(...batch) },
    );

    expect(offers.length).toBeGreaterThan(0);
    expect(streamed.length).toBe(offers.length);
  });
});
