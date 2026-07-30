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

  it("does not start work that timed out while waiting in the queue", async () => {
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const first = runBrowserScrapingExclusive(
      () => new Promise<void>((resolve) => {
        releaseFirst = resolve;
        markFirstStarted?.();
      }),
    );
    const controller = new AbortController();
    const skipped = runBrowserScrapingExclusive(
      async () => "must-not-run",
      { signal: controller.signal },
    );
    controller.abort(new Error("provider_scrape_budget_exhausted"));
    await firstStarted;
    releaseFirst?.();
    await first;
    await expect(skipped).rejects.toThrow("provider_scrape_budget_exhausted");
  });

  it("releases the queue after active work observes cancellation", async () => {
    const controller = new AbortController();
    const active = runBrowserScrapingExclusive(
      () => new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      }),
      { signal: controller.signal },
    );
    const next = runBrowserScrapingExclusive(async () => "next");
    controller.abort(new Error("provider_scrape_budget_exhausted"));
    await expect(active).rejects.toThrow("provider_scrape_budget_exhausted");
    await expect(next).resolves.toBe("next");
  });
});
