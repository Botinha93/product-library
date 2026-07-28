import { describe, expect, it } from "vitest";
import { runBrowserScrapingExclusive } from "../browser-scraping-queue.js";

describe("browser-scraping-queue", () => {
  it("runs tasks serially across concurrent callers", async () => {
    const order: number[] = [];
    const start = Date.now();

    const tasks = [1, 2, 3].map((id) =>
      runBrowserScrapingExclusive(async () => {
        order.push(id);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return id;
      }),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(80);
  });
});
