import type { RouteStrategy } from "../src/router/index.js";
/**
 * Assemble the results document (JSON) and render the markdown summary.
 */
import type { FailoverCell } from "./failover.js";
import type { BenchEnv, OpStats } from "./harness.js";
import type { OverheadCell } from "./overhead.js";
import { OPS, STRATEGIES } from "./overhead.js";

export interface BenchResults {
  meta: BenchEnv & {
    iterations: number;
    warmup: number;
    concurrency: number;
    /** Seed of the per-latency cell-order shuffle. */
    seed: number;
    failoverIterations: number;
    hangMs: number;
    smoke: boolean;
  };
  overhead: OverheadCell[];
  failover: FailoverCell[];
}

function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "—";
  }
  return ms < 1 ? `${(ms * 1000).toFixed(0)}µs` : `${ms.toFixed(2)}ms`;
}

function fmtUs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "—";
  }
  return `${(ms * 1000).toFixed(0)}`;
}

function statsCell(s: OpStats | undefined, base?: OpStats): string {
  if (!s || s.n === 0) {
    return "—";
  }
  if (base && base.n > 0) {
    const d = (p: keyof OpStats) => s[p] - base[p];
    return `${fmtUs(d("p50"))} / ${fmtUs(d("p95"))} / ${fmtUs(d("p99"))}`;
  }
  return `${fmtUs(s.p50)} / ${fmtUs(s.p95)} / ${fmtUs(s.p99)}`;
}

function overheadTable(cells: OverheadCell[], latencyMs: number): string[] {
  // Execution order is shuffled; display keeps the `direct` baseline first.
  const rows = cells
    .filter((c) => c.latencyMs === latencyMs)
    .toSorted(
      (a, b) =>
        a.candidates - b.candidates ||
        STRATEGIES.indexOf(a.strategy as RouteStrategy) -
          STRATEGIES.indexOf(b.strategy as RouteStrategy)
    );
  const direct = rows.find((c) => c.candidates === 0);
  const lines: string[] = [
    `| config | ${OPS.map((o) => `${o} p50/p95/p99 Δµs`).join(" | ")} |`,
    `| --- | ${OPS.map(() => "---").join(" | ")} |`,
  ];
  for (const c of rows) {
    const name =
      c.candidates === 0
        ? "direct adapter"
        : `router ${c.strategy} ×${c.candidates}`;
    if (c.candidates === 0) {
      lines.push(
        `| ${name} (absolute µs) | ${OPS.map((o) => statsCell(c.ops[o])).join(
          " | "
        )} |`
      );
    } else {
      lines.push(
        `| ${name} | ${OPS.map((o) => statsCell(c.ops[o], direct?.ops[o])).join(
          " | "
        )} |`
      );
    }
  }
  return lines;
}

function failoverTable(cells: FailoverCell[]): string[] {
  const lines: string[] = [
    "| failure | failover | idempotencyKey | fails over to B | p50 create | p50 error | outcome |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of cells) {
    const rate = Number.isFinite(c.failoverRate)
      ? `${(c.failoverRate * 100).toFixed(0)}%`
      : "—";
    const outcome = Object.entries(c.outcomes)
      .map(([k, v]) => `${k}×${v}`)
      .join(", ");
    lines.push(
      `| ${c.failure} | ${c.failover} | ${c.idempotencyKey ? "yes" : "no"} | ${rate} | ${c.successMs.n ? fmtMs(c.successMs.p50) : "—"} | ${c.failureMs.n ? fmtMs(c.failureMs.p50) : "—"} | ${outcome} |`
    );
  }
  return lines;
}

export function renderMarkdown(results: BenchResults): string {
  const { meta } = results;
  // The requested warmup is capped per cell, so report what actually ran.
  const warmupByLatency = [
    ...new Set(results.overhead.map((c) => `${c.latencyMs}ms→${c.warmup}`)),
  ].join(", ");
  const failoverWarmup = results.failover[0]?.warmup;
  const lines: string[] = [
    "# sbox-sdk router benchmark results",
    "",
    `- date: ${meta.date}`,
    `- commit: ${meta.sha}`,
    `- runtime: ${meta.node} (${meta.platform}/${meta.arch}, kernel ${meta.osRelease})`,
    `- machine: ${meta.cpu}, ${meta.cores} cores, ${meta.memoryGB} GB`,
    `- overhead cells: ${meta.iterations} timed iterations per cell; warmup` +
      ` per cell: ${warmupByLatency}` +
      ` (sequential at 0ms; concurrency ${meta.concurrency} when latency > 0)`,
    `- cell order: shuffled per latency, seed ${meta.seed}`,
    `- failover cells: ${meta.failoverIterations} iterations` +
      `${failoverWarmup === undefined ? "" : ` after ${failoverWarmup} warmup`};` +
      ` provider A hang ${meta.hangMs}ms`,
    meta.smoke ? "- **SMOKE RUN** — tiny iteration counts, do not cite" : "",
    "",
    "Overhead = routed minus direct at the same injected latency, in",
    "microseconds. The `direct` row shows absolute per-op latency in µs.",
    "Read the p50 column first: at 20ms/100ms injected latency under",
    "concurrency, the p95/p99 deltas are dominated by timer/event-loop",
    "jitter, so they can go negative or swing either way without meaning",
    "the router got faster or slower.",
    "",
  ];
  const latencies = [...new Set(results.overhead.map((c) => c.latencyMs))];
  for (const l of latencies) {
    lines.push(`## Overhead — injected latency ${l}ms`, "");
    lines.push(...overheadTable(results.overhead, l), "");
  }
  lines.push("## Failover — time to successful create on B", "");
  lines.push(...failoverTable(results.failover), "");
  return lines.join("\n");
}
