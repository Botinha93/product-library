import { describe, expect, it } from "vitest";
import { makeRefreshingTokenProvider } from "../auth.js";

describe("makeRefreshingTokenProvider", () => {
  it("preserves the refresh token when the provider omits it on refresh", async () => {
    const persisted: Array<{ accessToken: string; refreshToken?: string }> = [];
    const provider = makeRefreshingTokenProvider(
      {
        accessToken: "old-access",
        refreshToken: "refresh-keep",
        expiresAt: new Date(Date.now() - 1_000),
      },
      async () => ({
        accessToken: "new-access",
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
      {
        onRefresh: (tokenSet) => {
          persisted.push(tokenSet);
        },
      },
    );

    await expect(provider()).resolves.toBe("new-access");
    expect(persisted).toEqual([
      {
        accessToken: "new-access",
        refreshToken: "refresh-keep",
        expiresAt: expect.any(Date),
      },
    ]);
  });
});
