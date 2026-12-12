/**
 * `plan()` is a dry run of `create()`. The property tests drive random router
 * setups (strategies, regions, `requires`, snapshots, seeded health and
 * cooldowns) and check that, at every step, the routes `create()` actually
 * attempts are exactly the plan made just before it.
 */
import { describe, expect, it } from "vitest";

import { SandboxError } from "../internal/errors.js";
import type {
  CallContext,
  DriverHandle,
  ResolvedSandboxSpec,
  SandboxProvider,
} from "../internal/types.js";
import { memory } from "../memory/index.js";
import { failing } from "../testing/index.js";
import { memoryStatsStore, router } from "./index.js";
import type {
  RouteEvent,
  RouteStrategy,
  RouterOptions,
  RouteStat,
} from "./index.js";

const CTX: CallContext = { attempt: 1, fetch };

/** Run `create()` and swallow its failure (create may be sync or async). */
const tryCreate = async (
  rt: { create(spec: ResolvedSandboxSpec, ctx: CallContext): unknown },
  spec: ResolvedSandboxSpec,
  ctx: CallContext = CTX
): Promise<void> => {
  try {
    await rt.create(spec, ctx);
  } catch {
    // expected
  }
};

/** Park-Miller LCG: small, seedable, good enough for test generation. */
function rng(seed: number): () => number {
  let a = seed % 2_147_483_647 || 1;
  return () => {
    a = (a * 16_807) % 2_147_483_647;
    return (a - 1) / 2_147_483_646;
  };
}

/** A provider whose create fails with "no VM" while `fails()` says so. */
function flaky(
  name: string,
  base: SandboxProvider,
  fails: () => boolean
): SandboxProvider {
  return {
    ...base,
    create(spec, ctx) {
      if (fails()) {
        throw new SandboxError("Unauthorized", "scripted failure", {
          provider: name,
        });
      }
      return base.create(spec, ctx);
    },
  };
}

const REGIONS = ["us", "eu", "ap"] as const;

function scenario(seed: number) {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const n = 2 + Math.floor(r() * 4);
  const names = Array.from({ length: n }, (_, i) => `r${i}`);
  // Each step decides afresh which routes fail.
  let failing_ = new Set<string>();
  const candidates = names.map((name, i) => {
    // At least the first route is snapshot-capable, so `requires` can hold.
    const weak = i > 0 && r() < 0.3;
    const mem: SandboxProvider = memory({ idPrefix: name });
    const base: SandboxProvider = weak
      ? {
          ...mem,
          capabilities: { ...mem.capabilities, snapshot: "unsupported" },
        }
      : mem;
    return {
      costPerHour: r() < 0.25 ? undefined : Math.round(r() * 100) / 100,
      name,
      provider: flaky(name, base, () => failing_.has(name)),
      regions: r() < 0.4 ? REGIONS.filter(() => r() < 0.5) : undefined,
    };
  });
  const subset = new Set(names.filter(() => r() < 0.6));
  const custom: RouteStrategy = (routes) =>
    routes
      .filter((x) => subset.has(x.name))
      .toSorted((a, b) => b.name.localeCompare(a.name));
  const strategy = pick<RouteStrategy>([
    "priority",
    "cheapest",
    "fastest",
    "round-robin",
    custom,
  ]);
  return {
    candidates,
    names,
    pick,
    r,
    requires: r() < 0.3 ? (["snapshot"] as const) : ([] as const),
    setFailing(s: Set<string>) {
      failing_ = s;
    },
    strategy,
  };
}

describe("router.plan(): property: plan === what create() attempts", () => {
  for (let seed = 1; seed <= 60; seed++) {
    it(`seed ${seed}`, async () => {
      const s = scenario(seed);
      const store = memoryStatsStore();
      // Seed health: measured latency for some routes, a cooldown for others.
      for (const name of s.names) {
        const stat: RouteStat = {
          consecutiveFailures: 0,
          failures: 0,
          successes: 0,
          unhealthyUntil: 0,
        };
        if (s.r() < 0.6) {
          stat.latencyMs = Math.round(s.r() * 1000);
          stat.successes = 1;
        }
        if (s.r() < 0.25) {
          stat.consecutiveFailures = 3;
          stat.unhealthyUntil = Date.now() + 600_000;
        }
        await store.save(name, stat);
      }
      const events: RouteEvent[] = [];
      const opts: RouterOptions<"snapshot"> = {
        candidates: s.candidates,
        cooldownMs: 600_000,
        failover: "always",
        onRoute: (e) => {
          events.push(e);
        },
        requires: s.requires as readonly "snapshot"[],
        statsStore: store,
        strategy: s.strategy,
        unhealthyAfter: 2,
      };
      const rt = router(opts);

      for (let step = 0; step < 8; step++) {
        const spec: ResolvedSandboxSpec = {};
        const region = s.pick([undefined, undefined, ...REGIONS]);
        if (region) {
          spec.region = region;
        }
        if (s.r() < 0.15) {
          spec.fromSnapshot = `${s.pick([...s.names, "nowhere"])}:snap`;
        }
        s.setFailing(new Set(s.names.filter(() => s.r() < 0.5)));

        // Capture state strictly around plan(): it must observe, never act.
        events.length = 0;
        const statsBefore = await store.load(s.names);
        const plan = await rt.plan(spec);
        expect(events).toEqual([]);
        expect(await store.load(s.names)).toEqual(statsBefore);
        // Idempotent: nothing advanced, so the same question, same answer.
        expect(await rt.plan(spec)).toEqual(plan);
        expect(events).toEqual([]);

        const planned = plan.order
          .filter((e) => !e.excluded)
          .map((e) => e.route);
        const excluded = plan.order
          .filter((e) => e.excluded)
          .map((e) => e.route);

        // Every declared route appears exactly once, tried or excluded.
        expect([...planned, ...excluded].toSorted()).toEqual(
          [...s.names].toSorted()
        );
        if (plan.error) {
          expect(planned).toEqual([]);
        }
        if (s.strategy === "cheapest") {
          // Within a health group, cheapest first; unpriced routes last.
          const rate = (route: string): number =>
            plan.order.find((e) => e.route === route)?.costPerHour ??
            Number.POSITIVE_INFINITY;
          for (const group of [false, true]) {
            const costs = plan.order
              .filter((e) => !e.excluded && !!e.unhealthy === group)
              .map((e) => rate(e.route));
            expect(costs).toEqual(costs.toSorted((a, b) => a - b));
          }
        }

        events.length = 0;
        let created: DriverHandle | undefined;
        let thrown: unknown;
        try {
          created = await rt.create(spec, CTX);
        } catch (error) {
          thrown = error;
        }
        const selected = events.find((e) => e.type === "selected");
        const attempts = events
          .filter((e) => e.type === "attempt")
          .map((e) => (e as { route: string }).route);

        if (plan.error) {
          expect(selected).toBeUndefined();
          expect(thrown).toMatchObject({ code: plan.error.code });
          continue;
        }
        // create() selected exactly the planned order...
        expect(selected).toEqual({ order: planned, type: "selected" });
        // ...and attempted a prefix of it, in order (all of it if all failed).
        expect(attempts).toEqual(planned.slice(0, attempts.length));
        if (thrown !== undefined) {
          expect(attempts).toEqual(planned);
        }
        await created?.destroy(CTX);
      }
    });
  }
});

describe("router.plan(): explanations", () => {
  it("lists excluded routes with the reason", async () => {
    const rt = router({
      candidates: [
        { name: "weak", provider: failing({ name: "weak" }) },
        { name: "eu", provider: memory({ idPrefix: "eu" }), regions: ["eu"] },
        {
          costPerHour: 0.2,
          name: "us",
          provider: memory({ idPrefix: "us" }),
          regions: ["us"],
        },
      ],
      requires: ["snapshot"],
      strategy: "cheapest",
    });
    const plan = await rt.plan({ region: "us" });
    expect(plan.error).toBeUndefined();
    expect(plan.order).toEqual([
      {
        costPerHour: 0.2,
        latencyMs: undefined,
        provider: "memory",
        reason: "cheapest: 0.2/hour",
        route: "us",
      },
      {
        costPerHour: undefined,
        excluded: { reason: "missing required capability 'snapshot'" },
        provider: "weak",
        reason: "missing required capability 'snapshot'",
        route: "weak",
      },
      {
        costPerHour: undefined,
        excluded: { reason: "does not serve region 'us' (serves eu)" },
        provider: "memory",
        reason: "does not serve region 'us' (serves eu)",
        route: "eu",
      },
    ]);
  });

  it("explains a cooldown and still orders the route last", async () => {
    const store = memoryStatsStore();
    await store.save("a", {
      consecutiveFailures: 3,
      failures: 3,
      successes: 0,
      unhealthyUntil: Date.now() + 60_000,
    });
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      statsStore: store,
    });
    const plan = await rt.plan();
    expect(plan.order.map((e) => e.route)).toEqual(["b", "a"]);
    expect(plan.order[1]).toMatchObject({
      reason:
        "priority: declared #1; cooling down after 3 consecutive failures, so tried after healthy routes",
      unhealthy: true,
    });
    expect(plan.order[1]!.excluded).toBeUndefined();
  });

  it("does not claim healthy routes go first when the route is pinned", async () => {
    const store = memoryStatsStore();
    await store.save("b", {
      consecutiveFailures: 3,
      failures: 3,
      successes: 0,
      unhealthyUntil: Date.now() + 60_000,
    });
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      statsStore: store,
    });
    const plan = await rt.plan({ fromSnapshot: "b:snap1" });
    expect(plan.order[0]).toMatchObject({ route: "b", unhealthy: true });
    expect(plan.order[0]!.reason).toContain(
      "cooling down after 3 consecutive failures"
    );
    expect(plan.order[0]!.reason).not.toContain("healthy routes");
  });

  it("does not advance round-robin; create() does", async () => {
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      strategy: "round-robin",
    });
    const first = async () => (await rt.plan()).order[0]!.route;
    expect(await first()).toBe("a");
    expect(await first()).toBe("a");
    const h = await rt.create({}, CTX);
    expect(h.id.startsWith("a:")).toBe(true);
    expect(await first()).toBe("b");
  });

  it("reports the error create() would throw, without throwing", async () => {
    const rt = router({
      candidates: [{ name: "a", provider: memory(), regions: ["eu"] }],
    });
    const plan = await rt.plan({ region: "us" });
    expect(plan.error).toEqual({
      code: "Validation",
      message: "router: no route serves region 'us'",
    });
    await expect(rt.create({ region: "us" }, CTX)).rejects.toMatchObject({
      code: "Validation",
    });
  });

  it("pins to the snapshot's route and excludes the rest", async () => {
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
    });
    const plan = await rt.plan({ fromSnapshot: "b:snap1" });
    expect(plan.order.map((e) => [e.route, e.excluded?.reason])).toEqual([
      ["b", undefined],
      ["a", "snapshot is on route 'b'"],
    ]);
  });

  describe("retry stickiness", () => {
    const ambiguous = () => ({
      ...memory({ idPrefix: "a" }),
      create(): never {
        throw new SandboxError("Timeout", "slow", { provider: "a" });
      },
    });
    // Under the default `failover: "safe"` a spec key *allows* failing over,
    // so a pin only forms for a key that arrives via ctx. With "never", the
    // explicit spec key pins too.
    const build = (
      a: SandboxProvider = ambiguous(),
      extra: Partial<RouterOptions> = {}
    ) =>
      router({
        candidates: [
          { name: "a", provider: a },
          { name: "b", provider: memory({ idPrefix: "b" }) },
        ],
        ...extra,
      });
    const never = { failover: "never" } as const;

    it("pins a retry to the route that failed ambiguously (explicit spec key)", async () => {
      const rt = build(undefined, never);
      const spec = { idempotencyKey: "k1" };
      await expect(rt.create(spec, CTX)).rejects.toMatchObject({
        code: "Timeout",
      });
      const plan = await rt.plan(spec);
      expect(plan.order.map((e) => [e.route, e.excluded?.reason])).toEqual([
        ["a", undefined],
        ["b", "retry is pinned to route 'a'"],
      ]);
      // And create() agrees: the retry goes to "a" only, never to "b".
      const events: RouteEvent[] = [];
      const rt2 = router({
        candidates: [
          { name: "a", provider: ambiguous() },
          { name: "b", provider: memory({ idPrefix: "b" }) },
        ],
        failover: "never",
        onRoute: (e) => events.push(e),
      });
      await tryCreate(rt2, spec, CTX);
      events.length = 0;
      await tryCreate(rt2, spec, CTX);
      expect(events.find((e) => e.type === "selected")).toEqual({
        order: ["a"],
        type: "selected",
      });
    });

    it("does not pin other keys or a spec without one", async () => {
      const rt = build(undefined, never);
      await tryCreate(rt, { idempotencyKey: "k1" }, CTX);
      expect(
        (await rt.plan({ idempotencyKey: "k1" })).order[1]?.excluded
      ).toBeDefined();
      for (const spec of [{ idempotencyKey: "k2" }, {}]) {
        const plan = await rt.plan(spec);
        expect(plan.order.map((e) => e.route)).toEqual(["a", "b"]);
        expect(plan.order.every((e) => !e.excluded)).toBe(true);
      }
    });

    it("cannot see a key that only create()'s call context carries", async () => {
      const rt = build();
      // The SDK's generated key reaches create() via ctx, not the spec...
      await tryCreate(rt, {}, { ...CTX, idempotencyKey: "generated" });
      // ...which plan(spec) cannot see: no pin without the explicit key.
      expect((await rt.plan({})).order.every((e) => !e.excluded)).toBe(true);
      expect(
        (await rt.plan({ idempotencyKey: "generated" })).order[1]?.excluded
          ?.reason
      ).toBe("retry is pinned to route 'a'");
    });

    it("does not pin after an error that proves no VM was made", async () => {
      const rt = build(
        {
          ...memory({ idPrefix: "a" }),
          create() {
            throw new SandboxError("Unauthorized", "no", { provider: "a" });
          },
        },
        never
      );
      await tryCreate(rt, { idempotencyKey: "k1" }, CTX);
      const plan = await rt.plan({ idempotencyKey: "k1" });
      expect(plan.order.every((e) => !e.excluded)).toBe(true);
    });

    it("unpins once the retry succeeds", async () => {
      let up = false;
      const mem = memory({ idPrefix: "a" });
      const rt = build(
        {
          ...mem,
          create(spec, ctx) {
            if (!up) {
              throw new SandboxError("Timeout", "slow", { provider: "a" });
            }
            return mem.create(spec, ctx);
          },
        },
        never
      );
      const spec = { idempotencyKey: "k1" };
      await tryCreate(rt, spec, CTX);
      expect((await rt.plan(spec)).order[1]?.excluded).toBeDefined();
      up = true;
      await rt.create(spec, CTX);
      expect((await rt.plan(spec)).order.every((e) => !e.excluded)).toBe(true);
    });
  });

  it("cheapest orders by cost, unpriced last, and quotes the rate", async () => {
    const rt = router({
      candidates: [
        { costPerHour: 0.5, name: "a", provider: memory({ idPrefix: "a" }) },
        { costPerHour: 0.1, name: "b", provider: memory({ idPrefix: "b" }) },
        { name: "c", provider: memory({ idPrefix: "c" }) },
        { costPerHour: 0.3, name: "d", provider: memory({ idPrefix: "d" }) },
      ],
      strategy: "cheapest",
    });
    const plan = await rt.plan();
    expect(plan.order.map((e) => [e.route, e.costPerHour, e.reason])).toEqual([
      ["b", 0.1, "cheapest: 0.1/hour"],
      ["d", 0.3, "cheapest: 0.3/hour"],
      ["a", 0.5, "cheapest: 0.5/hour"],
      ["c", undefined, "cheapest: unpriced, sorts last"],
    ]);
  });

  it("changes with the costs it is given, and create() follows", async () => {
    const mk = (a: number, b: number) =>
      router({
        candidates: [
          { costPerHour: a, name: "a", provider: memory({ idPrefix: "a" }) },
          { costPerHour: b, name: "b", provider: memory({ idPrefix: "b" }) },
        ],
        strategy: "cheapest",
      });
    const first = async (rt: ReturnType<typeof mk>) =>
      (await rt.plan()).order[0]!.route;
    expect(await first(mk(1, 2))).toBe("a");
    const rt = mk(2, 1);
    expect(await first(rt)).toBe("b");
    expect((await rt.create({}, CTX)).id.startsWith("b:")).toBe(true);
  });

  it("leaves the stats store untouched and emits nothing", async () => {
    const store = memoryStatsStore();
    const saves: string[] = [];
    const watched = {
      load: store.load.bind(store),
      save(route: string, stat: RouteStat) {
        saves.push(route);
        return store.save(route, stat);
      },
    };
    const events: RouteEvent[] = [];
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      onRoute: (e) => events.push(e),
      statsStore: watched,
    });
    await rt.plan();
    await rt.plan({ region: "us" });
    expect(saves).toEqual([]);
    expect(events).toEqual([]);
    expect(await rt.stats()).toMatchObject([
      { failures: 0, name: "a", successes: 0 },
      { failures: 0, name: "b", successes: 0 },
    ]);
    // create() does record, so the assertion above has teeth.
    await rt.create({}, CTX);
    expect(saves).toEqual(["a"]);
    expect(events.map((e) => e.type)).toContain("selected");
  });

  it("reports stored health and latency for pinned routes", async () => {
    const store = memoryStatsStore();
    const until = Date.now() + 60_000;
    await store.save("a", {
      consecutiveFailures: 3,
      failures: 3,
      latencyMs: 250,
      successes: 1,
      unhealthyUntil: until,
    });
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      statsStore: store,
    });
    const plan = await rt.plan({ fromSnapshot: "a:snap" });
    expect(plan.order[0]).toMatchObject({
      latencyMs: 250,
      route: "a",
      unhealthy: true,
      unhealthyUntil: until,
    });
    expect(plan.order[0]!.excluded).toBeUndefined();
  });

  it("still pins when the stats store fails", async () => {
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      statsStore: {
        load() {
          throw new Error("store down");
        },
        save() {},
      },
    });
    const plan = await rt.plan({ fromSnapshot: "b:snap" });
    expect(plan.error).toBeUndefined();
    expect(plan.order.map((e) => [e.route, !!e.excluded])).toEqual([
      ["b", false],
      ["a", true],
    ]);
  });

  it("returns a SandboxError thrown by a custom strategy as the plan error", async () => {
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      strategy: () => {
        throw new SandboxError("Validation", "tenant has no available route", {
          provider: "router",
        });
      },
    });
    const plan = await rt.plan();
    expect(plan.error).toMatchObject({ code: "Validation" });
    expect(plan.error!.message).toContain("tenant has no available route");
    expect(plan.order.map((e) => [e.route, !!e.excluded])).toEqual([
      ["a", true],
      ["b", true],
    ]);
    // create() still throws the same error before trying any route.
    await expect(rt.create({}, CTX)).rejects.toMatchObject({
      code: "Validation",
      message: expect.stringContaining("tenant has no available route"),
    });
  });

  it("does not swallow a non-SandboxError from a custom strategy", async () => {
    const rt = router({
      candidates: [{ name: "a", provider: memory({ idPrefix: "a" }) }],
      strategy: () => {
        throw new TypeError("bug");
      },
    });
    await expect(rt.plan()).rejects.toThrow("bug");
    await expect(rt.create({}, CTX)).rejects.toThrow("bug");
  });

  it("fastest explains measured and unmeasured routes", async () => {
    const store = memoryStatsStore();
    await store.save("a", {
      consecutiveFailures: 0,
      failures: 0,
      latencyMs: 812.4,
      successes: 2,
      unhealthyUntil: 0,
    });
    const rt = router({
      candidates: [
        { name: "a", provider: memory({ idPrefix: "a" }) },
        { name: "b", provider: memory({ idPrefix: "b" }) },
      ],
      statsStore: store,
      strategy: "fastest",
    });
    const plan = await rt.plan();
    expect(plan.order.map((e) => [e.route, e.reason, e.latencyMs])).toEqual([
      [
        "b",
        "fastest: not measured yet, so tried first to measure it",
        undefined,
      ],
      ["a", "fastest: 812ms smoothed create latency", 812.4],
    ]);
  });
});
