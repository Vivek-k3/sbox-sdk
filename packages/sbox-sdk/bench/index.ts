/**
 * `pnpm bench` — measure the overhead `router()` adds per operation and the
 * failover timings for each `failover` mode. Writes
 * `bench/results/<date>-<sha>.json` (raw samples summary) and a markdown table.
 *
 * Flags:
 *   --smoke            tiny iteration counts, `-smoke` in the file name
 *   --iterations N     timed lifecycle iterations per overhead cell (def 1500)
 *   --warmup N         warmup iterations per cell (default 100; capped at 20
 *                      on injected-latency cells)
 *   --fo-iterations N  failover iterations per cell (default 200)
 *   --hang-ms N        provider-A hang before Timeout (default 50)
 *   --latency a,b,c    injected latencies (default 0,20,100)
 *   --concurrency N    concurrent iterations when latency > 0 (default 32)
 *   --paired           run only the paired concurrency section
 *   --no-paired        skip the paired concurrency section in a full run
 *   --paired-iterations N  timed paired iterations per cell (default 1000)
 *   --paired-warmup N      warmup paired iterations per cell (default 100)
 *   --paired-latency N     injected latency for paired cells (default 20)
 *   --paired-concurrency a,b,c  paired concurrencies (default 8,32,64)
 *   --seed N           cell-order shuffle seed (default: random, printed in
 *                      the report so a run's ordering can be reproduced)
 *   --out DIR          results directory (default bench/results)
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runFailover } from "./failover.js";
import { benchEnv } from "./harness.js";
import { runOverhead } from "./overhead.js";
import { runPaired } from "./paired.js";
import { renderMarkdown } from "./report.js";
import type { BenchResults } from "./report.js";

export interface BenchCliOptions {
  smoke: boolean;
  iterations: number;
  warmup?: number;
  failoverIterations: number;
  hangMs: number;
  latencies: number[];
  concurrency: number;
  paired: boolean;
  pairedOnly: boolean;
  pairedIterations: number;
  pairedWarmup: number;
  pairedLatency: number;
  pairedConcurrencies: number[];
  seed?: number;
  outDir: string;
  write: boolean;
}

export function parseArgs(argv: readonly string[]): BenchCliOptions {
  const o: BenchCliOptions = {
    concurrency: 32,
    failoverIterations: 200,
    hangMs: 50,
    iterations: 1500,
    latencies: [0, 20, 100],
    outDir: fileURLToPath(new URL("results", import.meta.url)),
    paired: true,
    pairedConcurrencies: [8, 32, 64],
    pairedIterations: 1000,
    pairedLatency: 20,
    pairedWarmup: 100,
    pairedOnly: false,
    smoke: false,
    write: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    const intArg = (min: number) => {
      const raw = next();
      const n = Number(raw);
      if (raw === undefined || !Number.isInteger(n) || n < min) {
        throw new Error(
          `${arg} expects an integer >= ${min}, got ${raw ?? "(missing)"}`
        );
      }
      return n;
    };
    if (arg === "--") {
      continue;
    }
    switch (arg) {
      case "--smoke":
        o.smoke = true;
        break;
      case "--iterations":
        o.iterations = intArg(1);
        break;
      case "--warmup":
        o.warmup = intArg(0);
        break;
      case "--fo-iterations":
        o.failoverIterations = intArg(1);
        break;
      case "--hang-ms":
        o.hangMs = intArg(0);
        break;
      case "--latency": {
        const raw = next();
        const latencies = String(raw).split(",").map(Number);
        if (
          raw === undefined ||
          raw === "" ||
          latencies.some((l) => !Number.isFinite(l) || l < 0)
        ) {
          throw new Error(`--latency expects numbers >= 0, got ${raw}`);
        }
        o.latencies = latencies;
        break;
      }
      case "--concurrency":
        o.concurrency = intArg(1);
        break;
      case "--paired":
        o.paired = true;
        o.pairedOnly = true;
        break;
      case "--no-paired":
        o.paired = false;
        break;
      case "--paired-iterations":
        o.pairedIterations = intArg(1);
        break;
      case "--paired-warmup":
        o.pairedWarmup = intArg(0);
        break;
      case "--paired-latency":
        o.pairedLatency = intArg(1);
        break;
      case "--paired-concurrency": {
        const raw = next();
        const concurrencies = String(raw).split(",").map(Number);
        if (
          raw === undefined ||
          raw === "" ||
          concurrencies.some((c) => !Number.isInteger(c) || c < 1)
        ) {
          throw new Error(
            `--paired-concurrency expects integers >= 1, got ${raw}`
          );
        }
        o.pairedConcurrencies = concurrencies;
        break;
      }
      case "--seed":
        o.seed = intArg(0);
        break;
      case "--out":
        o.outDir = String(next());
        break;
      case "--no-write":
        o.write = false;
        break;
      default:
        throw new Error(`unknown flag: ${arg}`);
    }
  }
  if (o.smoke) {
    o.iterations = Math.min(o.iterations, 40);
    o.failoverIterations = Math.min(o.failoverIterations, 10);
    o.hangMs = Math.min(o.hangMs, 10);
    o.warmup = Math.min(o.warmup ?? 10, 10);
    o.latencies = o.latencies.filter((l) => l <= 20);
    if (o.latencies.length === 0) {
      o.latencies = [0];
    }
    o.pairedIterations = Math.min(o.pairedIterations, 30);
    o.pairedWarmup = Math.min(o.pairedWarmup, 10);
  }
  if (o.pairedOnly && !o.paired) {
    throw new Error("--paired and --no-paired cannot be used together");
  }
  return o;
}

export async function runBench(o: BenchCliOptions): Promise<BenchResults> {
  const progress = (msg: string) => console.log(`[bench] ${msg}`);
  const seed = o.seed ?? Math.floor(Math.random() * 2 ** 31);
  const overhead = o.pairedOnly
    ? []
    : await runOverhead({
        concurrency: o.concurrency,
        iterations: o.iterations,
        latencies: o.latencies,
        onProgress: progress,
        seed,
        warmup: o.warmup ?? 100,
      });
  const failover = o.pairedOnly
    ? []
    : await runFailover({
        hangMs: o.hangMs,
        iterations: o.failoverIterations,
        onProgress: progress,
      });
  const paired = o.paired
    ? await runPaired({
        concurrencies: o.pairedConcurrencies,
        iterations: o.pairedIterations,
        latencyMs: o.pairedLatency,
        onProgress: progress,
        seed,
        warmup: o.pairedWarmup,
      })
    : [];
  return {
    failover,
    meta: {
      ...benchEnv(),
      concurrency: o.concurrency,
      failoverIterations: o.failoverIterations,
      hangMs: o.hangMs,
      iterations: o.iterations,
      pairedConcurrencies: o.pairedConcurrencies,
      pairedIterations: o.pairedIterations,
      pairedLatency: o.pairedLatency,
      pairedWarmup: o.pairedWarmup,
      pairedOnly: o.pairedOnly,
      seed,
      smoke: o.smoke,
      warmup: o.warmup ?? 100,
    },
    overhead,
    paired,
  };
}

async function main(): Promise<void> {
  const o = parseArgs(process.argv.slice(2));
  const results = await runBench(o);
  const md = renderMarkdown(results);
  if (o.write) {
    await mkdir(o.outDir, { recursive: true });
    const base = `${results.meta.date}-${results.meta.sha}${o.smoke ? "-smoke" : ""}`;
    const jsonPath = path.join(o.outDir, `${base}.json`);
    const mdPath = path.join(o.outDir, `${base}.md`);
    await writeFile(jsonPath, `${JSON.stringify(results, null, 2)}\n`);
    await writeFile(mdPath, md);
    console.log(`[bench] wrote ${jsonPath}`);
    console.log(`[bench] wrote ${mdPath}`);
  }
  console.log(md);
}

// import.meta.filename needs Node 20.11+; engines allow 20.10, so go
// through fileURLToPath for the entry-point comparison.
const isMain =
  process.argv[1] &&
  // oxlint-disable-next-line unicorn/prefer-import-meta-properties -- import.meta.filename needs Node 20.11+; engines allow 20.10
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  await main();
}
