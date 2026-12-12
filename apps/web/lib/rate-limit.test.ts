import { setTimeout as sleep } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { createRateLimiter, getClientId } from "./rate-limit";
import type { SharedFactory } from "./rate-limit";

const clock = (start = 1_000_000) => {
  let t = start;
  return {
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
};

// No Redis in tests: this is the "not configured" path.
const noShared: SharedFactory = () => Promise.resolve(null);

const failing: SharedFactory = () =>
  Promise.resolve({
    limit: () => Promise.reject(new Error("ERR max requests limit exceeded")),
  });

const allowed = async (
  limiter: { limit: (id: string) => Promise<{ success: boolean }> },
  id: string
): Promise<boolean> => {
  const result = await limiter.limit(id);
  return result.success;
};

describe("in-memory limiter", () => {
  it("allows up to max requests per window, then blocks", async () => {
    const c = clock();
    const limiter = createRateLimiter(
      { max: 3, prefix: "t", windowSeconds: 60 },
      { now: c.now, shared: noShared }
    );

    const results = [];
    for (let i = 0; i < 4; i += 1) {
      results.push(await limiter.limit("ip"));
    }
    expect(results.map((r) => r.success)).toEqual([true, true, true, false]);
    expect(results[0].remaining).toBe(2);
    expect(results[3].remaining).toBe(0);
    expect(results[3].source).toBe("memory");
  });

  it("reports when the window resets", async () => {
    const c = clock();
    const limiter = createRateLimiter(
      { max: 1, prefix: "t", windowSeconds: 60 },
      { now: c.now, shared: noShared }
    );
    await limiter.limit("ip");
    c.advance(10_000);
    const blocked = await limiter.limit("ip");
    expect(blocked.success).toBe(false);
    expect(blocked.reset).toBe(1_000_000 + 60_000);
  });

  it("frees capacity as the window slides", async () => {
    const c = clock();
    const limiter = createRateLimiter(
      { max: 2, prefix: "t", windowSeconds: 60 },
      { now: c.now, shared: noShared }
    );
    await limiter.limit("ip");
    await limiter.limit("ip");
    expect(await allowed(limiter, "ip")).toBe(false);
    c.advance(61_000);
    expect(await allowed(limiter, "ip")).toBe(true);
  });

  it("counts clients separately", async () => {
    const limiter = createRateLimiter(
      { max: 1, prefix: "t", windowSeconds: 60 },
      { shared: noShared }
    );
    expect(await allowed(limiter, "a")).toBe(true);
    expect(await allowed(limiter, "b")).toBe(true);
    expect(await allowed(limiter, "a")).toBe(false);
  });

  it("enforces a per-day window the same way", async () => {
    const c = clock();
    const limiter = createRateLimiter(
      { max: 50, prefix: "d", windowSeconds: 86_400 },
      { now: c.now, shared: noShared }
    );
    for (let i = 0; i < 50; i += 1) {
      c.advance(60_000);
      expect(await allowed(limiter, "ip")).toBe(true);
    }
    expect(await allowed(limiter, "ip")).toBe(false);
    c.advance(86_400_000);
    expect(await allowed(limiter, "ip")).toBe(true);
  });
});

describe("shared store", () => {
  it("uses the shared limiter when available", async () => {
    const limiter = createRateLimiter(
      { max: 5, prefix: "t", windowSeconds: 60 },
      {
        shared: () =>
          Promise.resolve({
            limit: () =>
              Promise.resolve({
                limit: 5,
                remaining: 4,
                reset: 123,
                success: true,
              }),
          }),
      }
    );
    expect(await limiter.limit("ip")).toEqual({
      limit: 5,
      remaining: 4,
      reset: 123,
      source: "shared",
      success: true,
    });
  });

  it("falls back to memory instead of throwing when the store errors", async () => {
    const limiter = createRateLimiter(
      { max: 1, prefix: "t", windowSeconds: 60 },
      { shared: failing }
    );
    expect(await limiter.limit("ip")).toMatchObject({
      source: "memory",
      success: true,
    });
    expect(await allowed(limiter, "ip")).toBe(false);
  });

  it("denies, rather than falls back, when failClosed", async () => {
    const limiter = createRateLimiter(
      { failClosed: true, max: 100, prefix: "t", windowSeconds: 60 },
      { shared: failing }
    );
    expect(await limiter.limit("global")).toMatchObject({
      remaining: 0,
      source: "unavailable",
      success: false,
    });
  });

  it("denies when a failClosed store hangs past the timeout", async () => {
    const limiter = createRateLimiter(
      {
        failClosed: true,
        failClosedTimeoutMs: 20,
        max: 100,
        prefix: "t",
        windowSeconds: 60,
      },
      {
        shared: () =>
          Promise.resolve({
            limit: () =>
              sleep(5000, undefined, { ref: false }).then(() => ({
                limit: 100,
                remaining: 99,
                reset: 0,
                success: true,
              })),
          }),
      }
    );
    expect(await limiter.limit("global")).toMatchObject({
      source: "unavailable",
      success: false,
    });
  });

  it("failClosed does not block when no store is configured", async () => {
    const limiter = createRateLimiter(
      { failClosed: true, max: 100, prefix: "t", windowSeconds: 60 },
      { shared: noShared }
    );
    expect(await allowed(limiter, "global")).toBe(true);
  });
});

describe("getClientId", () => {
  it("uses the first forwarded address", () => {
    const req = new Request("http://x", {
      headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.1" },
    });
    expect(getClientId(req)).toBe("1.2.3.4");
  });

  it("falls back to x-real-ip, then unknown", () => {
    expect(
      getClientId(
        new Request("http://x", { headers: { "x-real-ip": "9.9.9.9" } })
      )
    ).toBe("9.9.9.9");
    expect(getClientId(new Request("http://x"))).toBe("unknown");
  });
});
