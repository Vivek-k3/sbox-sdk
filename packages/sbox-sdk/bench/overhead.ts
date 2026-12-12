/**
 * Overhead benchmark: time `create`, `exec` (commands.run), `files.write`,
 * `files.read` and `destroy` on a latency-injected memory provider, directly
 * vs through `router()` with 2 and 5 candidates under each strategy.
 *
 * The measured "overhead" is the routed p-quantile minus the direct one at the
 * same injected latency: the fixed SDK cost the router adds per call.
 */
import { createSandboxClient } from "../src/internal/client.js";
import type { SandboxClient } from "../src/internal/types.js";
import { memory } from "../src/memory/index.js";
import { router } from "../src/router/index.js";
import type { RouteStrategy } from "../src/router/index.js";
import {
  gcIfAvailable,
  mulberry32,
  nowMs,
  runIterations,
  shuffled,
  summarize,
  withLatency,
} from "./harness.js";
import type { OpStats } from "./harness.js";

export const OPS = [
  "create",
  "exec",
  "files.write",
  "files.read",
  "destroy",
] as const;
export type Op = (typeof OPS)[number];

export const STRATEGIES: readonly RouteStrategy[] = [
  "priority",
  "cheapest",
  "fastest",
  "round-robin",
];

export const CANDIDATE_COUNTS: readonly number[] = [2, 5];

export interface OverheadCell {
  /** Injected provider latency in ms (applied to every adapter call). */
  latencyMs: number;
  /** 0 = direct adapter call (no router). */
  candidates: number;
  /** "direct" for the baseline, else the router strategy name. */
  strategy: string;
  /** Timed lifecycle iterations in this cell. */
  iterations: number;
  /** Unmeasured iterations that ran before the timed ones (per cell). */
  warmup: number;
  concurrency: number;
  ops: Record<Op, OpStats>;
}

export interface OverheadOptions {
  latencies: readonly number[];
  iterations: number;
  warmup: number;
  /** Concurrency for timed iterations (latency > 0 cells). */
  concurrency: number;
  /**
   * Seed for the cell-order shuffle (reported so a surprising order can be
   * reproduced). Fixed `0` default keeps library callers deterministic.
   */
  seed?: number;
  strategies?: readonly RouteStrategy[];
  candidateCounts?: readonly number[];
  onProgress?: (msg: string) => void;
}

const ROUTE_NAMES = ["a", "b", "c", "d", "e"] as const;

export function makeClient(
  latencyMs: number,
  candidates: number,
  strategy: RouteStrategy | "direct"
): SandboxClient {
  if (strategy === "direct") {
    return createSandboxClient({
      provider: withLatency(memory(), latencyMs),
      telemetry: false,
    });
  }
  const routes = ROUTE_NAMES.slice(0, candidates).map((name, i) => ({
    costPerHour: 0.02 * (i + 1),
    name,
    provider: withLatency(memory({ idPrefix: name }), latencyMs),
  }));
  return createSandboxClient({
    provider: router({
      candidates: routes,
      // Health demotion is disabled so every iteration still attempts routes
      // in strategy order — the bench measures routing, not cooldown.
      strategy,
      unhealthyAfter: Number.MAX_SAFE_INTEGER,
    }),
    telemetry: false,
  });
}

const PAYLOAD = `sbox bench payload ${"x".repeat(64)}`;

async function iteration(
  client: SandboxClient,
  samples?: Record<Op, number[]>
): Promise<void> {
  const time = async <T>(op: Op, fn: () => Promise<T>): Promise<T> => {
    const t0 = nowMs();
    const out = await fn();
    samples?.[op].push(nowMs() - t0);
    return out;
  };
  const sb = await time("create", () => client.create());
  try {
    await time("exec", () => sb.commands.run("echo bench"));
    await time("files.write", () => sb.files.write("/tmp/bench.txt", PAYLOAD));
    await time("files.read", async () =>
      (await sb.files.read("/tmp/bench.txt")).text()
    );
  } finally {
    await time("destroy", () => sb.destroy());
  }
}

export async function runOverhead(
  opts: OverheadOptions
): Promise<OverheadCell[]> {
  const strategies = opts.strategies ?? STRATEGIES;
  const counts = opts.candidateCounts ?? CANDIDATE_COUNTS;
  const rand = mulberry32(opts.seed ?? 0);
  const cells: OverheadCell[] = [];
  for (const latencyMs of opts.latencies) {
    // Shuffle the cell order: running `direct` (or any config) first every
    // time biases its samples toward cold-heap/JIT artifacts. The seed is
    // recorded in the report so an odd-looking order can be reproduced.
    const configs = shuffled(
      [
        { candidates: 0, strategy: "direct" as const },
        ...counts.flatMap((candidates) =>
          strategies.map((strategy) => ({ candidates, strategy }))
        ),
      ],
      rand
    );
    for (const cfg of configs) {
      const label =
        cfg.strategy === "direct"
          ? "direct"
          : `router ${cfg.strategy} (${cfg.candidates} candidates)`;
      const warmup = latencyMs > 0 ? Math.min(opts.warmup, 20) : opts.warmup;
      opts.onProgress?.(
        `overhead: latency=${latencyMs}ms ${label} — warmup ${warmup}, timed ${opts.iterations}`
      );
      // Collect the previous cell's garbage before timing this one.
      gcIfAvailable();
      const client = makeClient(latencyMs, cfg.candidates, cfg.strategy);
      const samples: Record<Op, number[]> = {
        create: [],
        destroy: [],
        exec: [],
        "files.read": [],
        "files.write": [],
      };
      const concurrency = latencyMs > 0 ? opts.concurrency : 1;
      // Unmeasured warmup of the full op path: JIT warm-up plus seeded
      // `fastest` latency stats. Capped on injected-latency cells where each
      // warmup iteration costs real wall time.
      // `fastest` ranks unmeasured routes first, so under concurrency the
      // whole warmup would pile onto one unmeasured route and leave the rest
      // unmeasured into the timed phase. Measure each route once
      // sequentially before warming up concurrently.
      const seedIters =
        cfg.strategy === "fastest" && concurrency > 1
          ? Math.min(warmup, cfg.candidates)
          : 0;
      await runIterations(seedIters, 1, () => iteration(client));
      await runIterations(warmup - seedIters, concurrency, () =>
        iteration(client)
      );
      await runIterations(opts.iterations, concurrency, () =>
        iteration(client, samples)
      );
      cells.push({
        candidates: cfg.candidates,
        concurrency,
        iterations: opts.iterations,
        latencyMs,
        warmup,
        ops: {
          create: summarize(samples.create),
          destroy: summarize(samples.destroy),
          exec: summarize(samples.exec),
          "files.read": summarize(samples["files.read"]),
          "files.write": summarize(samples["files.write"]),
        },
        strategy: typeof cfg.strategy === "string" ? cfg.strategy : "custom",
      });
    }
  }
  return cells;
}
