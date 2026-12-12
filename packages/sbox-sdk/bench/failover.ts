/**
 * Failover benchmark: route `create` over [failing A, healthy B] and measure
 * the time to a successful create on B (or to the surfaced error) for each
 * failure kind × `failover` mode × idempotency-key combination.
 *
 * The matrix doubles as executable documentation of the failover semantics:
 * `safe` fails over only on errors that prove no VM was created, or when the
 * caller passed `idempotencyKey`; `always` fails over on any error; `never`
 * never does.
 */
import { createSandboxClient } from "../src/internal/client.js";
import { SandboxError } from "../src/internal/errors.js";
import { memory } from "../src/memory/index.js";
import { routeOf, router } from "../src/router/index.js";
import { failingCreate, FAILURE_KINDS, nowMs, summarize } from "./harness.js";
import type { FailureKind, OpStats } from "./harness.js";

export type FailoverMode = "safe" | "always" | "never";

export const FAILOVER_MODES: readonly FailoverMode[] = [
  "safe",
  "always",
  "never",
];

export interface FailoverOutcome {
  ok: boolean;
  /** Route that served the create ("b" on failover), absent on failure. */
  route?: string;
  /** Error code when the create did not succeed. */
  errorCode?: string;
  /** Wall time of client.create() in ms. */
  ms: number;
  /** How many times provider A's create was invoked for this attempt. */
  attemptsOnA: number;
}

export interface FailoverCell {
  failure: FailureKind;
  failover: FailoverMode;
  idempotencyKey: boolean;
  iterations: number;
  /** Unmeasured iterations that ran before the timed ones (per cell). */
  warmup: number;
  /** Fraction of iterations that succeeded on route B. */
  failoverRate: number;
  /** Outcome tallies: e.g. { "ok:b": 190, "err:Timeout": 10 }. */
  outcomes: Record<string, number>;
  /** Wall time of the create call, split by outcome. */
  successMs: OpStats;
  failureMs: OpStats;
  /** Mean provider-A attempts per iteration (documents retry/failover paths). */
  meanAttemptsOnA: number;
}

export interface FailoverOptions {
  iterations: number;
  /** How long provider A's create hangs before its Timeout error. */
  hangMs: number;
  /** Unmeasured iterations per cell before timing starts. [2] */
  warmup?: number;
  failures?: readonly FailureKind[];
  modes?: readonly FailoverMode[];
  onProgress?: (msg: string) => void;
}

export async function runFailover(
  opts: FailoverOptions
): Promise<FailoverCell[]> {
  const failures = opts.failures ?? FAILURE_KINDS;
  const modes = opts.modes ?? FAILOVER_MODES;
  const cells: FailoverCell[] = [];
  for (const failure of failures) {
    for (const failover of modes) {
      for (const useKey of [false, true]) {
        opts.onProgress?.(
          `failover: ${failure} × ${failover} × idem=${useKey} — ${opts.iterations} iters`
        );
        const a = failingCreate(memory(), failure, {
          hangMs: opts.hangMs,
          name: "a",
        });
        const client = createSandboxClient({
          provider: router({
            candidates: [
              a.provider,
              { name: "b", provider: memory({ idPrefix: "b" }) },
            ],
            failover,
            // Never demote A: every iteration must attempt A first so the
            // failover timing is measured per attempt, not bypassed by cooldown.
            unhealthyAfter: Number.MAX_SAFE_INTEGER,
          }),
          // Isolate router policy: the client's own retry would re-enter the
          // router with the same idempotency key and stick to route A.
          retry: { retries: 0 },
          telemetry: false,
        });
        const outcomes: FailoverOutcome[] = [];
        const warmup = opts.warmup ?? 2;
        for (let i = 0; i < warmup; i++) {
          try {
            const sb = await client.create(
              useKey ? { idempotencyKey: `bench-warmup-${i}` } : {}
            );
            await sb.destroy();
          } catch {
            // Warmup only primes JIT and router bookkeeping; `never` cells
            // fail by design and their errors don't matter here.
          }
        }
        for (let i = 0; i < opts.iterations; i++) {
          const before = a.attempts();
          const spec = useKey
            ? { idempotencyKey: `bench-${failure}-${failover}-${i}` }
            : {};
          const t0 = nowMs();
          try {
            const sb = await client.create(spec);
            const ms = nowMs() - t0;
            outcomes.push({
              attemptsOnA: a.attempts() - before,
              ms,
              ok: true,
              route: routeOf(sb)?.route,
            });
            await sb.destroy();
          } catch (e) {
            outcomes.push({
              attemptsOnA: a.attempts() - before,
              errorCode: e instanceof SandboxError ? e.code : "Unknown",
              ms: nowMs() - t0,
              ok: false,
            });
          }
        }
        const tally: Record<string, number> = {};
        const successMs: number[] = [];
        const failureMs: number[] = [];
        let failovers = 0;
        for (const o of outcomes) {
          const key = o.ok ? `ok:${o.route}` : `err:${o.errorCode}`;
          tally[key] = (tally[key] ?? 0) + 1;
          if (o.ok && o.route === "b") {
            failovers++;
          }
          (o.ok ? successMs : failureMs).push(o.ms);
        }
        cells.push({
          failover,
          failoverRate: outcomes.length
            ? failovers / outcomes.length
            : Number.NaN,
          failure,
          failureMs: summarize(failureMs),
          idempotencyKey: useKey,
          iterations: outcomes.length,
          meanAttemptsOnA:
            outcomes.reduce((s, o) => s + o.attemptsOnA, 0) /
            (outcomes.length || 1),
          outcomes: tally,
          successMs: summarize(successMs),
          warmup,
        });
      }
    }
  }
  return cells;
}
