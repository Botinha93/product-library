import { describe, expect, it, vi } from "vitest";
import {
  isBlockedScrapeError,
  withProxyRotationOnBlock,
} from "../scrape-proxy-retry.js";

describe("scrape-proxy-retry", () => {
  it("does not start another proxy attempt after cancellation", async () => {
    const controller = new AbortController();
    const run = vi.fn(async () => {
      controller.abort(new Error("provider_scrape_budget_exhausted"));
      throw new Error("proxy_unavailable");
    });

    await expect(
      withProxyRotationOnBlock({ maxProxyRetriesOnBlock: 3 }, run, { signal: controller.signal }),
    ).rejects.toThrow("provider_scrape_budget_exhausted");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("detects blocked scrape errors", () => {
    expect(isBlockedScrapeError({ code: "blocked", message: "x" })).toBe(true);
    expect(isBlockedScrapeError(new Error("googleshopping:blocked"))).toBe(true);
    expect(isBlockedScrapeError(new Error("blocked: block_page:captcha"))).toBe(true);
    expect(isBlockedScrapeError(new Error("empty_results"))).toBe(false);
  });

  it("rotates via onProviderBlock when blocked", async () => {
    const onProviderBlock = vi.fn();
    const onConnectionFailure = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce({ code: "blocked", message: "captcha" })
      .mockResolvedValueOnce("ok");

    const result = await withProxyRotationOnBlock(
      { onProviderBlock, onConnectionFailure, maxProxyRetriesOnBlock: 3 },
      run,
    );

    expect(result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(onProviderBlock).toHaveBeenCalledTimes(1);
    expect(onConnectionFailure).not.toHaveBeenCalled();
  });

  it("rethrows non-retriable errors immediately", async () => {
    const onProviderBlock = vi.fn();
    const onConnectionFailure = vi.fn();
    const run = vi.fn().mockRejectedValue(new Error("parse_error: bad html"));

    await expect(
      withProxyRotationOnBlock({ onProviderBlock, onConnectionFailure, maxProxyRetriesOnBlock: 3 }, run),
    ).rejects.toThrow("parse_error");
    expect(onProviderBlock).not.toHaveBeenCalled();
    expect(onConnectionFailure).not.toHaveBeenCalled();
  });

  it("rotates via onConnectionFailure when the proxy connection fails", async () => {
    const onProviderBlock = vi.fn();
    const onConnectionFailure = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"))
      .mockResolvedValueOnce("ok");

    const result = await withProxyRotationOnBlock(
      { onProviderBlock, onConnectionFailure, maxProxyRetriesOnBlock: 3 },
      run,
    );

    expect(result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(2);
    expect(onConnectionFailure).toHaveBeenCalledTimes(1);
    expect(onProviderBlock).not.toHaveBeenCalled();
  });

  it("falls back to legacy onBlocked for block errors", async () => {
    const onBlocked = vi.fn();
    const run = vi
      .fn()
      .mockRejectedValueOnce({ code: "blocked", message: "captcha" })
      .mockResolvedValueOnce("ok");

    await withProxyRotationOnBlock({ onBlocked, maxProxyRetriesOnBlock: 3 }, run);
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it("calls onScrapeSuccess after a successful attempt", async () => {
    const onScrapeSuccess = vi.fn();
    const run = vi.fn().mockResolvedValue("ok");

    const result = await withProxyRotationOnBlock({ onScrapeSuccess, maxProxyRetriesOnBlock: 3 }, run);

    expect(result).toBe("ok");
    expect(onScrapeSuccess).toHaveBeenCalledTimes(1);
  });

  it("keeps rotating past any fixed count when unlimited (0)", async () => {
    const onProviderBlock = vi.fn();
    let attempts = 0;
    const run = vi.fn(async () => {
      attempts += 1;
      // Far more blocks than the old hardcoded ceiling of 5.
      if (attempts < 12) throw { code: "blocked", message: "captcha" };
      return "ok";
    });

    const result = await withProxyRotationOnBlock({ onProviderBlock, maxProxyRetriesOnBlock: 0 }, run);

    expect(result).toBe("ok");
    expect(run).toHaveBeenCalledTimes(12);
    expect(onProviderBlock).toHaveBeenCalledTimes(11);
  });

  it("defaults to unlimited rotation when no cap is configured", async () => {
    let attempts = 0;
    const run = vi.fn(async () => {
      attempts += 1;
      if (attempts < 8) throw new Error("net::ERR_TUNNEL_CONNECTION_FAILED");
      return "ok";
    });

    await expect(withProxyRotationOnBlock({}, run)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledTimes(8);
  });

  it("stops at the configured cap and surfaces the last error", async () => {
    const run = vi.fn().mockRejectedValue({ code: "blocked", message: "captcha" });

    await expect(
      withProxyRotationOnBlock({ maxProxyRetriesOnBlock: 3 }, run),
    ).rejects.toMatchObject({ code: "blocked" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("reports each rotation attempt so endless rotation is visible", async () => {
    const onRotationAttempt = vi.fn();
    let attempts = 0;
    const run = vi.fn(async () => {
      attempts += 1;
      if (attempts < 3) throw { code: "blocked", message: "captcha" };
      return "ok";
    });

    await withProxyRotationOnBlock({ onRotationAttempt, maxProxyRetriesOnBlock: 0 }, run);

    expect(onRotationAttempt.mock.calls.map(([detail]) => detail.attempt)).toEqual([1, 2]);
  });
});
