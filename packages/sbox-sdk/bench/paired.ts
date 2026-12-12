/**
 * Paired concurrency benchmark: direct and routed lifecycles run as
 * overlapping pairs in the same event loop, with the start order flipped every
 * iteration. Each sample is
 * the per-iteration routed-minus-direct delta, so slow or fast event-loop
 * blocks hit both sides of the pair together.
 *
 * Unlike `overhead.ts`, which compares p-quantiles of separate contiguous
 * cells, this measures the paired difference distribution. That collapses the
 * per-block baseline shift that dominates the unpaired injected-latency cells.
 */
import type { SandboxClient } from "../src/internal/types.js";
import {
  gcIfAvailable,
  mulberry32,
  nowMs,
  runIterations,
  shuffled,
  summarize,
} from "./harness.js";
import type { OpStats } from "./harness.js";
import { makeClient } from "./overhead.js";

export const PAIRED_OPS = ["create", "exec", "destroy"] as const;
export type PairedOp = (typeof PAIRED_OPS)[number];

export const PAIRED_CONCURRENCIES: readonly number[] = [8, 32, 64];
export const PAIRED_CANDIDATE_COUNTS: readonly number[] = [2, 5];

export interface PairedCell {
  /** Injected provider latency in ms (applied to every adapter call). */
  latencyMs: number;
  /** Router candidate count. */
  candidates: number;
  /** Paired cells currently measure the priority strategy. */
  strategy: "priority";
  concurrency: number;
  /** Timed paired iterations in this cell. */
  iterations: number;
  /** Unmeasured paired iterations that ran before the timed ones. */
  warmup: number;
  /** Per-iteration routed-minus-direct deltas, in ms. */
  ops: Record<PairedOp, OpStats>;
}

export interface PairedOptions {
  /** Injected provider latency in ms. Paired cells only make sense above 0. */
  latencyMs: number;
  iterations: number;
  warmup: number;
  /** Concurrencies to measure, one cell per concurrency x candidate count. */
  concurrencies?: readonly number[];
  candidateCounts?: readonly number[];
  /** Seed for the cell-order shuffle, matching the unpaired harness. */
  seed?: number;
  onProgress?: (msg: string) => void;
}

interface Timed<T> {
  ms: number;
  out: T;
}

async function timed<T>(fn: () => Promise<T>): Promise<Timed<T>> {
  const t0 = nowMs();
  const out = await fn();
  return { ms: nowMs() - t0, out };
}

/**
 * Time `direct` and `routed` in overlapping pairs. Starting both before
 * awaiting either one makes them share the same event-loop conditions; `flip`
 * selects which timer is registered first, and alternating it across
 * iterations removes timer callback order bias.
 */
async function timedPair<TD, TR>(
  flip: boolean,
  direct: () => Promise<TD>,
  routed: () => Promise<TR>
): Promise<{ direct: Timed<TD>; routed: Timed<TR> }> {
  if (flip) {
    const routedPromise = timed(routed);
    const directPromise = timed(direct);
    const [routedOut, directOut] = await Promise.all([
      routedPromise,
      directPromise,
    ]);
    return { direct: directOut, routed: routedOut };
  }
  const directPromise = timed(direct);
  const routedPromise = timed(routed);
  const [directOut, routedOut] = await Promise.all([
    directPromise,
    routedPromise,
  ]);
  return { direct: directOut, routed: routedOut };
}

function emptyDeltas(): Record<PairedOp, number[]> {
  return { create: [], destroy: [], exec: [] };
}

async function pairedIteration(
  direct: SandboxClient,
  routed: SandboxClient,
  orderIndex: number,
  deltas?: Record<PairedOp, number[]>
): Promise<void> {
  const flip = orderIndex % 2 === 1;
  const created = await timedPair(
    flip,
    () => direct.create(),
    () => routed.create()
  );
  deltas?.create.push(created.routed.ms - created.direct.ms);
  try {
    const execed = await timedPair(
      flip,
      () => created.direct.out.commands.run("echo bench"),
      () => created.routed.out.commands.run("echo bench")
    );
    deltas?.exec.push(execed.routed.ms - execed.direct.ms);
  } finally {
    const destroyed = await timedPair(
      flip,
      () => created.direct.out.destroy(),
      () => created.routed.out.destroy()
    );
    deltas?.destroy.push(destroyed.routed.ms - destroyed.direct.ms);
  }
}

export async function runPaired(opts: PairedOptions): Promise<PairedCell[]> {
  const concurrencies = opts.concurrencies ?? PAIRED_CONCURRENCIES;
  const counts = opts.candidateCounts ?? PAIRED_CANDIDATE_COUNTS;
  const rand = mulberry32(opts.seed ?? 0);
  const cells: PairedCell[] = [];
  const configs = shuffled(
    concurrencies.flatMap((concurrency) =>
      counts.map((candidates) => ({ candidates, concurrency }))
    ),
    rand
  );
  for (const cfg of configs) {
    opts.onProgress?.(
      `paired: latency=${opts.latencyMs}ms router priority (${cfg.candidates} candidates) ` +
        `at concurrency ${cfg.concurrency} — warmup ${opts.warmup}, timed ${opts.iterations}`
    );
    gcIfAvailable();
    const direct = makeClient(opts.latencyMs, 0, "direct");
    const routed = makeClient(opts.latencyMs, cfg.candidates, "priority");
    const deltas = emptyDeltas();
    await runIterations(
      opts.warmup,
      cfg.concurrency,
      (_i, workerId, workerIteration) =>
        pairedIteration(direct, routed, workerId + workerIteration)
    );
    await runIterations(
      opts.iterations,
      cfg.concurrency,
      (_i, workerId, workerIteration) =>
        pairedIteration(direct, routed, workerId + workerIteration, deltas)
    );
    cells.push({
      candidates: cfg.candidates,
      concurrency: cfg.concurrency,
      iterations: opts.iterations,
      latencyMs: opts.latencyMs,
      ops: {
        create: summarize(deltas.create),
        destroy: summarize(deltas.destroy),
        exec: summarize(deltas.exec),
      },
      strategy: "priority",
      warmup: opts.warmup,
    });
  }
  return cells;
}
