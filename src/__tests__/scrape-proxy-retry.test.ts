import { describe, expect, it, vi } from "vitest";
import {
  isBlockedScrapeError,
  withProxyRotationOnBlock,
} from "../scrape-proxy-retry.js";

describe("scrape-proxy-retry", () => {
  it("detects blocked scrape errors", () => {
    expect(isBlockedScrapeError({ code: "blocked", message: "x" })).toBe(true);
    expect(isBlockedScrapeError(new Error("googleshopping:blocked"))).toBe(true);
    expect(isBlockedScrapeError(new Error("blocked: block_page:captcha"))).toBe(true);
    expect(isBlockedScrapeError(new Error("empty_results"))).toBe(false);
  });

  it("rotates proxy and retries when blocked", async () => {
    const onBlocked = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce({ code: "blocked", message: "captcha" })
      .mockResolvedValueOnce("ok");

    const result = await withProxyRotationOnBlock({ onBlocked, maxProxyRetriesOnBlock: 3 }, run);

    expect(result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it("rethrows non-block errors immediately", async () => {
    const onBlocked = vi.fn();
    const run = vi.fn().mockRejectedValue(new Error("network down"));

    await expect(
      withProxyRotationOnBlock({ onBlocked, maxProxyRetriesOnBlock: 3 }, run),
    ).rejects.toThrow("network down");
    expect(onBlocked).not.toHaveBeenCalled();
  });
});
