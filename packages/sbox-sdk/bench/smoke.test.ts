/**
 * CI smoke for the bench harness: tiny iteration counts so the code is
 * exercised in CI without slowing `pnpm test` (vitest only globs src/**).
 * Run explicitly via `pnpm bench:smoke`.
 */
import { describe, expect, it } from "vitest";

import { runFailover } from "./failover.js";
import { runOverhead } from "./overhead.js";
import { PAIRED_OPS, runPaired } from "./paired.js";
import { renderMarkdown } from "./report.js";

describe("bench smoke", () => {
  it("overhead cells produce sane stats", async () => {
    const cells = await runOverhead({
      candidateCounts: [2],
      concurrency: 4,
      iterations: 30,
      latencies: [0, 10],
      strategies: ["priority"],
      warmup: 5,
    });
    expect(cells).toHaveLength(4);
    for (const c of cells) {
      expect(c.ops.create.n).toBe(30);
      expect(c.ops.exec.p50).toBeGreaterThanOrEqual(0);
      expect(c.ops["files.read"].p99).toBeGreaterThanOrEqual(
        c.ops["files.read"].min
      );
      if (c.latencyMs === 10) {
        expect(c.ops.create.p50).toBeGreaterThanOrEqual(9);
      }
    }
  });

  it("paired cells produce per-iteration delta stats", async () => {
    const cells = await runPaired({
      candidateCounts: [2],
      concurrencies: [2],
      iterations: 12,
      latencyMs: 5,
      warmup: 2,
    });
    expect(cells).toHaveLength(1);
    const cell = cells[0]!;
    expect(cell.candidates).toBe(2);
    expect(cell.concurrency).toBe(2);
    expect(cell.iterations).toBe(12);
    expect(cell.strategy).toBe("priority");
    expect(Object.keys(cell.ops).toSorted()).toEqual(
      [...PAIRED_OPS].toSorted()
    );
    for (const op of PAIRED_OPS) {
      expect(cell.ops[op].n).toBe(12);
      expect(Number.isFinite(cell.ops[op].mean)).toBe(true);
      expect(Number.isFinite(cell.ops[op].p50)).toBe(true);
    }
  });

  it("failover matrix matches documented semantics", async () => {
    const cells = await runFailover({ hangMs: 5, iterations: 5 });
    expect(cells).toHaveLength(18);
    const get = (failure: string, failover: string, key: boolean) =>
      cells.find(
        (c) =>
          c.failure === failure &&
          c.failover === failover &&
          c.idempotencyKey === key
      )!;
    // never: first error always surfaces, no failover regardless of key.
    for (const f of ["fast-5xx", "hang", "no-vm"]) {
      expect(get(f, "never", false).failoverRate).toBe(0);
      expect(get(f, "never", true).failoverRate).toBe(0);
    }
    // always: every failure mode fails over.
    for (const f of ["fast-5xx", "hang", "no-vm"]) {
      expect(get(f, "always", false).failoverRate).toBe(1);
    }
    // safe: definite no-VM errors fail over; ambiguous ones need a key.
    expect(get("no-vm", "safe", false).failoverRate).toBe(1);
    expect(get("fast-5xx", "safe", false).failoverRate).toBe(0);
    expect(get("fast-5xx", "safe", true).failoverRate).toBe(1);
    expect(get("hang", "safe", false).failoverRate).toBe(0);
    expect(get("hang", "safe", true).failoverRate).toBe(1);
    // Hang cells pay the hang time before failing over.
    expect(get("hang", "always", false).successMs.p50).toBeGreaterThanOrEqual(
      4
    );
  });

  it("renders a markdown report", async () => {
    const overhead = await runOverhead({
      candidateCounts: [2],
      concurrency: 2,
      iterations: 10,
      latencies: [0],
      strategies: ["priority"],
      warmup: 2,
    });
    const failover = await runFailover({
      hangMs: 2,
      iterations: 3,
      modes: ["always"],
    });
    const paired = await runPaired({
      candidateCounts: [2],
      concurrencies: [2],
      iterations: 4,
      latencyMs: 1,
      warmup: 1,
    });
    const md = renderMarkdown({
      failover,
      meta: {
        arch: "arm64",
        concurrency: 2,
        cores: 1,
        cpu: "test",
        date: "2026-01-01",
        failoverIterations: 3,
        hangMs: 2,
        iterations: 10,
        memoryGB: 1,
        node: "v0",
        osRelease: "0",
        pairedConcurrencies: [2],
        pairedIterations: 4,
        pairedLatency: 1,
        pairedWarmup: 1,
        pairedOnly: false,
        platform: "test",
        seed: 1,
        sha: "abc1234",
        smoke: true,
        warmup: 2,
      },
      overhead,
      paired,
    });
    expect(md).toContain("| config |");
    expect(md).toContain("| concurrency | candidates |");
    expect(md).toContain("| failure |");
    expect(md).toContain("SMOKE");
  });
});
