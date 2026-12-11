/**
 * Assemble the results document (JSON) and render the markdown summary.
 */
import type { FailoverCell } from "./failover.js";
import type { BenchEnv, OpStats } from "./harness.js";
import type { OverheadCell } from "./overhead.js";
import { OPS } from "./overhead.js";

export interface BenchResults {
  meta: BenchEnv & {
    iterations: number;
    warmup: number;
    concurrency: number;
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
  const rows = cells.filter((c) => c.latencyMs === latencyMs);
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
    "| failure | failover | idempotencyKey | fails over to B | p50 create | outcome |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of cells) {
    const rate = Number.isFinite(c.failoverRate)
      ? `${(c.failoverRate * 100).toFixed(0)}%`
      : "—";
    const outcome = Object.entries(c.outcomes)
      .map(([k, v]) => `${k}×${v}`)
      .join(", ");
    lines.push(
      `| ${c.failure} | ${c.failover} | ${c.idempotencyKey ? "yes" : "no"} | ${rate} | ${fmtMs(c.successMs.n ? c.successMs.p50 : c.failureMs.p50)} | ${outcome} |`
    );
  }
  return lines;
}

export function renderMarkdown(results: BenchResults): string {
  const { meta } = results;
  const lines: string[] = [
    "# sbox-sdk router benchmark results",
    "",
    `- date: ${meta.date}`,
    `- commit: ${meta.sha}`,
    `- runtime: ${meta.node} (${meta.platform}/${meta.arch}, kernel ${meta.osRelease})`,
    `- machine: ${meta.cpu}, ${meta.cores} cores, ${meta.memoryGB} GB`,
    `- overhead cells: ${meta.iterations} timed iterations after ${meta.warmup} warmup` +
      ` (sequential at 0ms; concurrency ${meta.concurrency} when latency > 0)`,
    `- failover cells: ${meta.failoverIterations} iterations; provider A hang ${meta.hangMs}ms`,
    meta.smoke ? "- **SMOKE RUN** — tiny iteration counts, do not cite" : "",
    "",
    "Overhead = routed minus direct at the same injected latency, in",
    "microseconds. The `direct` row shows absolute per-op latency in µs.",
    "Negative deltas at injected latency are event-loop jitter under",
    "concurrency — the delta is constant, the latency term dominates.",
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
