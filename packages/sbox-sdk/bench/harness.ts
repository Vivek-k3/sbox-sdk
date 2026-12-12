/**
 * Shared bench harness: fake providers with injected latency/failures, timing
 * and percentile helpers, and the machine/environment descriptor recorded in
 * every results file.
 */
import { execSync } from "node:child_process";
import os from "node:os";
import { performance } from "node:perf_hooks";

import { SandboxError } from "../src/internal/errors.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  ListFilter,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
} from "../src/internal/types.js";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function nowMs(): number {
  return performance.now();
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return Number.NaN;
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return sorted[idx]!;
}

export interface OpStats {
  n: number;
  mean: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function summarize(samples: readonly number[]): OpStats {
  const sorted = [...samples].toSorted((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / (sorted.length || 1);
  return {
    max: sorted.at(-1) ?? Number.NaN,
    mean,
    min: sorted[0] ?? Number.NaN,
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
}

/* oxlint-disable no-bitwise, unicorn/prefer-math-trunc, unicorn/numeric-separators-style -- a PRNG is defined in bit math */
/** mulberry32 — a small seeded PRNG so cell-order shuffles are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/* oxlint-enable no-bitwise, unicorn/prefer-math-trunc, unicorn/numeric-separators-style */

/** Deterministic Fisher–Yates shuffle driven by `rand`. */
export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

/**
 * Run a GC cycle if `node --expose-gc` exposed `global.gc`; a no-op
 * otherwise. Called between cells so one cell's allocations don't
 * bleed into the next cell's samples.
 */
export function gcIfAvailable(): void {
  (globalThis as { gc?: () => void }).gc?.();
}

/**
 * Run `fn` `iters` times, `concurrency` at a time. Besides the global
 * iteration index, `fn` receives the worker id and that worker's own iteration
 * count; paired measurements need the per-worker count to alternate call order
 * even when the concurrency width is even.
 */
export async function runIterations(
  iters: number,
  concurrency: number,
  fn: (i: number, workerId: number, workerIteration: number) => Promise<void>
): Promise<void> {
  if (concurrency <= 1) {
    for (let i = 0; i < iters; i++) {
      await fn(i, 0, i);
    }
    return;
  }
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, iters) },
      async (_, workerId) => {
        let workerIteration = 0;
        while (next < iters) {
          const i = next++;
          await fn(i, workerId, workerIteration++);
        }
      }
    )
  );
}

// ---------------------------------------------------------------------------
// Latency-injecting provider wrapper
// ---------------------------------------------------------------------------

const sleepFirst = <T>(it: AsyncIterator<T>, ms: number): AsyncIterator<T> => {
  let delayed = false;
  return {
    async next() {
      if (!delayed) {
        delayed = true;
        await sleep(ms);
      }
      return it.next();
    },
    async return(value?: unknown) {
      return (await it.return?.(value)) ?? { done: true, value: undefined };
    },
  } as AsyncIterator<T>;
};

/**
 * Wrap a provider so every adapter call lands `ms` later — a stand-in for
 * provider/network latency. `exec`/`spawn`/`connectProcess`/`createPty` return
 * synchronously by contract, so the delay lands on the stream's first `next()`.
 * Templates and volumes are not wrapped (the router does not route them).
 */
export function withLatency<P extends SandboxProvider>(
  provider: P,
  ms: number
): P {
  if (ms <= 0) {
    return provider;
  }
  const wrapExec = (ex: DriverExec): DriverExec =>
    new Proxy(ex, {
      get(target, prop) {
        if (prop === Symbol.asyncIterator) {
          return () => sleepFirst(target[Symbol.asyncIterator](), ms);
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const wrapHandle = (inner: DriverHandle): DriverHandle =>
    new Proxy(inner, {
      get(target, prop) {
        const v = Reflect.get(target, prop) as unknown;
        if (typeof v !== "function") {
          return v;
        }
        const fn = v as (...args: unknown[]) => unknown;
        if (prop === "exec") {
          return (...args: unknown[]) =>
            wrapExec(fn.apply(target, args) as DriverExec);
        }
        if (prop === "spawn" || prop === "connectProcess") {
          return (...args: unknown[]) =>
            Promise.resolve(fn.apply(target, args)).then((ex) =>
              wrapExec(ex as DriverExec)
            );
        }
        if (prop === "fork") {
          return (...args: unknown[]) =>
            (fn.apply(target, args) as DriverHandle[]).map(wrapHandle);
        }
        return async (...args: unknown[]) => {
          await sleep(ms);
          return fn.apply(target, args);
        };
      },
    });
  const create = async (
    spec: ResolvedSandboxSpec,
    ctx: CallContext
  ): Promise<DriverHandle> => {
    await sleep(ms);
    return wrapHandle(await provider.create(spec, ctx));
  };
  const connect = async (
    id: string,
    ctx: CallContext
  ): Promise<DriverHandle> => {
    await sleep(ms);
    return wrapHandle(await provider.connect(id, ctx));
  };
  const out: SandboxProvider = {
    ...provider,
    connect,
    create,
    ...(provider.getOrCreate
      ? {
          getOrCreate: async (
            spec: ResolvedSandboxSpec & { name: string },
            ctx: CallContext
          ) => {
            await sleep(ms);
            return wrapHandle(await provider.getOrCreate!(spec, ctx));
          },
        }
      : {}),
    ...(provider.list
      ? {
          async *list(
            filter: ListFilter | undefined,
            ctx: CallContext
          ): AsyncIterable<SandboxInfo> {
            await sleep(ms);
            yield* provider.list!(filter, ctx);
          },
        }
      : {}),
    ...(provider.verify
      ? {
          verify: async (ctx: CallContext) => {
            await sleep(ms);
            return provider.verify!(ctx);
          },
        }
      : {}),
    ...(provider.dispose
      ? {
          dispose: async () => {
            await sleep(ms);
            return provider.dispose!();
          },
        }
      : {}),
  };
  return out as P;
}

// ---------------------------------------------------------------------------
// Failing providers for the failover benchmark
// ---------------------------------------------------------------------------

export type FailureKind = "fast-5xx" | "hang" | "no-vm";

export const FAILURE_KINDS: readonly FailureKind[] = [
  "fast-5xx",
  "hang",
  "no-vm",
];

/**
 * Wrap `base` so `create()` fails the way `kind` describes; every other handle
 * method still works. Returns the wrapper plus a counter of create attempts.
 */
export function failingCreate(
  base: SandboxProvider,
  kind: FailureKind,
  opts: { hangMs: number; name: string }
): { provider: SandboxProvider; attempts: () => number } {
  let calls = 0;
  const create = async (
    _spec: ResolvedSandboxSpec,
    _ctx: CallContext
  ): Promise<DriverHandle> => {
    calls++;
    if (kind === "hang") {
      // The create promise does not settle until the provider/SDK-side timeout
      // fires, then surfaces a Timeout error (ambiguous: a VM may exist).
      await sleep(opts.hangMs);
      throw new SandboxError(
        "Timeout",
        `create timed out after ${opts.hangMs}ms`,
        {
          provider: opts.name,
          timedOut: true,
        }
      );
    }
    if (kind === "fast-5xx") {
      // Immediate server error: quick, but ambiguous (not a definite no-VM).
      throw new SandboxError("Provider", "HTTP 503 Service Unavailable", {
        provider: opts.name,
        retryable: true,
        status: 503,
      });
    }
    // Definite no-VM error: proves the provider rejected the create up front.
    throw new SandboxError("QuotaExceeded", "out of credit", {
      provider: opts.name,
    });
  };
  return {
    attempts: () => calls,
    provider: { ...base, create, name: opts.name },
  };
}

// ---------------------------------------------------------------------------
// Environment info
// ---------------------------------------------------------------------------

export interface BenchEnv {
  date: string;
  sha: string;
  node: string;
  platform: string;
  arch: string;
  osRelease: string;
  cpu: string;
  cores: number;
  memoryGB: number;
}

export function benchEnv(): BenchEnv {
  let sha = "unknown";
  try {
    sha = execSync("git rev-parse --short HEAD", { encoding: "utf-8" }).trim();
  } catch {
    // not a git checkout (e.g. npm tarball) — keep "unknown"
  }
  const cpus = os.cpus();
  return {
    arch: process.arch,
    cores: cpus.length,
    cpu: cpus[0]?.model ?? "unknown",
    date: new Date().toISOString().slice(0, 10),
    memoryGB: Math.round(os.totalmem() / 2 ** 30),
    node: process.version,
    osRelease: os.release(),
    platform: process.platform,
    sha,
  };
}
