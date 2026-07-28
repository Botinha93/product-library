import { describe, expect, it } from "vitest";
import { mergeMercadoLivreOffers } from "../providers/mercado-livre-composite.js";
import type { ProductOfferCandidate } from "../types.js";

function offer(
  partial: Partial<ProductOfferCandidate> & Pick<ProductOfferCandidate, "externalId" | "title">,
): ProductOfferCandidate {
  return {
    source: "mercadolivre",
    currency: "BRL",
    raw: {},
    ...partial,
  };
}

describe("mercado-livre-composite", () => {
  it("returns scraped offers unchanged when API list is empty", () => {
    const scraped = [offer({ externalId: "MLB111", title: "Cadeira", price: 100 })];
    expect(mergeMercadoLivreOffers(scraped, [])).toEqual(scraped);
  });

  it("enriches scraped offers matched by MLB id", () => {
    const scraped = [
      offer({
        externalId: "MLB111",
        title: "Cadeira Gamer",
        price: 999,
        url: "https://produto.mercadolivre.com.br/MLB-111",
      }),
    ];
    const api = [
      offer({
        externalId: "MLB111",
        title: "Cadeira Gamer Pro",
        imageUrl: "https://http2.mlstatic.com/api.jpg",
        sellerName: "Loja Oficial",
      }),
    ];
    const merged = mergeMercadoLivreOffers(scraped, api);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.price).toBe(999);
    expect(merged[0]!.imageUrl).toBe("https://http2.mlstatic.com/api.jpg");
    expect(merged[0]!.sellerName).toBe("Loja Oficial");
    expect((merged[0]!.raw as { merged?: boolean }).merged).toBe(true);
  });

  it("enriches by overlapping title when id differs", () => {
    const scraped = [offer({ externalId: "SCRAPE1", title: "Mesa Escritório Compacta", price: 450 })];
    const api = [
      offer({
        externalId: "MLB222",
        title: "Mesa Escritório Compacta 120cm",
        imageUrl: "https://example.com/mesa.jpg",
      }),
    ];
    const merged = mergeMercadoLivreOffers(scraped, api);
    expect(merged[0]!.externalId).toBe("SCRAPE1");
    expect(merged[0]!.imageUrl).toBe("https://example.com/mesa.jpg");
  });

  it("does not append unmatched API rows", () => {
    const scraped = [offer({ externalId: "MLB111", title: "Cadeira", price: 100 })];
    const api = [offer({ externalId: "MLB999", title: "Something Else", price: 50 })];
    const merged = mergeMercadoLivreOffers(scraped, api);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.externalId).toBe("MLB111");
  });
});
