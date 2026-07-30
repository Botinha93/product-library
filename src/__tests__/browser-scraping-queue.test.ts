import { afterEach, describe, expect, it } from "vitest";
import {
  configureBrowserScrapingQueue,
  resetBrowserScrapingQueueForTests,
  runBrowserScrapingExclusive,
} from "../browser-scraping-queue.js";

describe("browser-scraping-queue", () => {
  afterEach(() => resetBrowserScrapingQueueForTests());

  it("runs tasks for the same site serially", async () => {
    const order: number[] = [];
    const start = Date.now();

    const tasks = [1, 2, 3].map((id) =>
      runBrowserScrapingExclusive(
        async () => {
          order.push(id);
          await new Promise((resolve) => setTimeout(resolve, 30));
          return id;
        },
        { site: "googleshopping" },
      ),
    );

    const results = await Promise.all(tasks);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(80);
  });

  it("runs different sites in parallel", async () => {
    // The whole point of the rework: Google Shopping must not gate the others.
    const active = new Set<string>();
    let maxConcurrent = 0;

    const tasks = ["googleshopping", "amazon", "shopee", "mercadolivre"].map((site) =>
      runBrowserScrapingExclusive(
        async () => {
          active.add(site);
          maxConcurrent = Math.max(maxConcurrent, active.size);
          await new Promise((resolve) => setTimeout(resolve, 30));
          active.delete(site);
          return site;
        },
        { site },
      ),
    );

    await Promise.all(tasks);
    expect(maxConcurrent).toBe(4);
  });

  it("honours the global concurrency cap across sites", async () => {
    configureBrowserScrapingQueue({ concurrency: 2 });
    let inFlight = 0;
    let maxConcurrent = 0;

    const tasks = ["googleshopping", "amazon", "shopee", "mercadolivre"].map((site) =>
      runBrowserScrapingExclusive(
        async () => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
        },
        { site },
      ),
    );

    await Promise.all(tasks);
    expect(maxConcurrent).toBe(2);
  });

  it("reports how long a same-site request waited in the queue", async () => {
    const waits: number[] = [];
    const tasks = [1, 2].map((id) =>
      runBrowserScrapingExclusive(
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return id;
        },
        { site: "amazon", onDequeued: (waitMs) => waits.push(waitMs) },
      ),
    );
    await Promise.all(tasks);
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThanOrEqual(20);
  });

  it("does not start work that was cancelled while waiting in the queue", async () => {
    let releaseFirst: (() => void) | undefined;
    let markFirstStarted: (() => void) | undefined;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const first = runBrowserScrapingExclusive(
      () => new Promise<void>((resolve) => {
        releaseFirst = resolve;
        markFirstStarted?.();
      }),
      { site: "googleshopping" },
    );
    const controller = new AbortController();
    const skipped = runBrowserScrapingExclusive(
      async () => "must-not-run",
      { site: "googleshopping", signal: controller.signal },
    );
    controller.abort(new Error("provider_scrape_ceiling_reached"));
    await firstStarted;
    releaseFirst?.();
    await first;
    await expect(skipped).rejects.toThrow("provider_scrape_ceiling_reached");
  });

  it("releases the queue after active work observes cancellation", async () => {
    const controller = new AbortController();
    const active = runBrowserScrapingExclusive(
      () => new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      }),
      { site: "googleshopping", signal: controller.signal },
    );
    const next = runBrowserScrapingExclusive(async () => "next", { site: "googleshopping" });
    controller.abort(new Error("provider_scrape_ceiling_reached"));
    await expect(active).rejects.toThrow("provider_scrape_ceiling_reached");
    await expect(next).resolves.toBe("next");
  });
});
