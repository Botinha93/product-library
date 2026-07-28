import { describe, expect, it } from "vitest";
import { mergeAmazonOffers } from "../providers/amazon-composite.js";
import type { ProductOfferCandidate } from "../types.js";

function offer(
  partial: Partial<ProductOfferCandidate> & Pick<ProductOfferCandidate, "externalId" | "title">,
): ProductOfferCandidate {
  return {
    source: "amazon",
    currency: "BRL",
    raw: {},
    ...partial,
  };
}

describe("amazon-composite", () => {
  it("returns scraped offers unchanged when API list is empty", () => {
    const scraped = [offer({ externalId: "B0AAA", title: "Cadeira", price: 100 })];
    expect(mergeAmazonOffers(scraped, [])).toEqual(scraped);
  });

  it("enriches scraped offers matched by ASIN", () => {
    const scraped = [
      offer({
        externalId: "B0AAA",
        title: "Cadeira Gamer",
        price: 999,
        url: "https://www.amazon.com.br/dp/B0AAA",
      }),
    ];
    const api = [
      offer({
        externalId: "B0AAA",
        title: "Cadeira Gamer Pro",
        imageUrl: "https://m.media-amazon.com/images/I/api.jpg",
      }),
    ];
    const merged = mergeAmazonOffers(scraped, api);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.price).toBe(999);
    expect(merged[0]!.imageUrl).toBe("https://m.media-amazon.com/images/I/api.jpg");
    expect((merged[0]!.raw as { merged?: boolean }).merged).toBe(true);
  });

  it("enriches by overlapping title when ASIN differs", () => {
    const scraped = [offer({ externalId: "SCRAPE1", title: "Mesa Escritório Compacta", price: 450 })];
    const api = [
      offer({
        externalId: "B0BBB",
        title: "Mesa Escritório Compacta 120cm",
        imageUrl: "https://example.com/mesa.jpg",
      }),
    ];
    const merged = mergeAmazonOffers(scraped, api);
    expect(merged[0]!.externalId).toBe("SCRAPE1");
    expect(merged[0]!.imageUrl).toBe("https://example.com/mesa.jpg");
  });

  it("does not append unmatched API catalog rows without prices", () => {
    const scraped = [offer({ externalId: "B0AAA", title: "Cadeira", price: 100 })];
    const api = [offer({ externalId: "B0ZZZ", title: "Something Else" })];
    const merged = mergeAmazonOffers(scraped, api);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.externalId).toBe("B0AAA");
  });
});
