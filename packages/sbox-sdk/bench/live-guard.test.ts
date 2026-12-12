/**
 * Unit tests for the bench:live cost guard. Pure arithmetic: no provider is
 * contacted and no credentials are read. Run via `pnpm bench:smoke`.
 */
import { describe, expect, it } from "vitest";

import {
  MAX_SANDBOXES_WITHOUT_YES,
  MAX_WARMUP,
  assertWarmupWithinCap,
  overCostGuard,
  refusalMessage,
  sandboxesPerProvider,
  totalSandboxes,
} from "./live-guard.js";

const plan = (over: Partial<Parameters<typeof overCostGuard>[0]> = {}) => ({
  iterations: 8,
  sweepOnly: false,
  warmup: 1,
  yes: false,
  ...over,
});

describe("bench:live cost guard", () => {
  it("counts warmup plus three modes per iteration, per provider", () => {
    expect(sandboxesPerProvider({ iterations: 8, warmup: 1 })).toBe(25);
    expect(sandboxesPerProvider({ iterations: 1, warmup: 0 })).toBe(3);
  });

  it("accepts the default plan on one provider", () => {
    expect(totalSandboxes(plan(), 1)).toBe(25);
    expect(overCostGuard(plan(), 1)).toBe(false);
  });

  it("accepts a total exactly at the ceiling and refuses one above it", () => {
    // 1 provider: warmup 1 + 3 * 13 = 40.
    expect(totalSandboxes(plan({ iterations: 13 }), 1)).toBe(
      MAX_SANDBOXES_WITHOUT_YES
    );
    expect(overCostGuard(plan({ iterations: 13 }), 1)).toBe(false);
    expect(overCostGuard(plan({ iterations: 14 }), 1)).toBe(true);
  });

  it("refuses too many iterations", () => {
    expect(overCostGuard(plan({ iterations: 50 }), 1)).toBe(true);
  });

  it("refuses too many warmup sandboxes, not only too many iterations", () => {
    // The old guard looked only at iterations: this plan has 1 iteration but
    // 500 warmups, 503 real sandboxes.
    const p = plan({ iterations: 1, warmup: 500 });
    expect(totalSandboxes(p, 1)).toBe(503);
    expect(overCostGuard(p, 1)).toBe(true);
  });

  it("sums across providers: an iteration count fine for one is refused for several", () => {
    expect(overCostGuard(plan(), 1)).toBe(false);
    expect(totalSandboxes(plan(), 2)).toBe(50);
    expect(overCostGuard(plan(), 2)).toBe(true);
    expect(overCostGuard(plan(), 4)).toBe(true);
    // 4 providers x (warmup 1 + 3 x 3) = 40, right at the ceiling.
    expect(overCostGuard(plan({ iterations: 3 }), 4)).toBe(false);
    expect(overCostGuard(plan({ iterations: 4 }), 4)).toBe(true);
  });

  it("does not count providers that will not run", () => {
    expect(totalSandboxes(plan(), 0)).toBe(0);
    expect(overCostGuard(plan({ iterations: 1000 }), 0)).toBe(false);
  });

  it("--yes lifts the total ceiling", () => {
    expect(overCostGuard(plan({ yes: true }), 4)).toBe(false);
    expect(overCostGuard(plan({ iterations: 100, yes: true }), 4)).toBe(false);
  });

  it("never refuses a sweep-only run, which creates nothing", () => {
    expect(totalSandboxes(plan({ sweepOnly: true, warmup: 5 }), 4)).toBe(0);
    expect(overCostGuard(plan({ iterations: 1000, sweepOnly: true }), 4)).toBe(
      false
    );
  });

  it("caps --warmup, and --yes does not lift the cap", () => {
    expect(() => assertWarmupWithinCap(0)).not.toThrow();
    expect(() => assertWarmupWithinCap(MAX_WARMUP)).not.toThrow();
    expect(() => assertWarmupWithinCap(MAX_WARMUP + 1)).toThrow(/--warmup/);
    expect(() => assertWarmupWithinCap(500)).toThrow(/cap of 5/);
  });

  it("the refusal message states the total, the limit and the way out", () => {
    const msg = refusalMessage(plan(), 3);
    expect(msg).toContain("75");
    expect(msg).toContain(String(MAX_SANDBOXES_WITHOUT_YES));
    expect(msg).toContain("--yes");
    expect(msg).toContain("--dry-run");
  });
});
