# bench/

Reproducible, in-process benchmarks measuring what `router()` adds on top of a
direct adapter call, plus a failover-timing matrix that doubles as executable
documentation of the `failover` modes. Nothing here ships in the npm package
(`files` is limited to `dist/`).

## Run

```sh
pnpm bench                 # full run: writes bench/results/<date>-<sha>.{json,md}
pnpm bench -- --smoke      # tiny iteration counts, sanity check only
pnpm bench:smoke           # CI-safe vitest smoke (not part of `pnpm test`)
```

`pnpm bench` runs under `node --expose-gc` so a GC cycle runs between
cells.

Useful flags: `--iterations N` (default 1500), `--warmup N` (default 100,
capped at 20 on injected-latency cells), `--latency a,b,c` (default `0,20,100`),
`--concurrency N` (default 32 for latency > 0 cells; 0ms cells always run
sequentially), `--fo-iterations N` (failover iterations, default 200),
`--hang-ms N` (provider-A hang, default 50), `--seed N` (cell-order
shuffle seed; default random, printed in the report), `--out DIR`,
`--no-write`.

## What it measures

### 1. Router overhead (`bench/overhead.ts`)

Every candidate is the in-memory provider (`memory()`) wrapped in
`withLatency(p, ms)`, which delays each adapter call by a fixed amount —
a stand-in for provider/network latency. For each latency in {0, 20, 100}ms
and each config (direct, and `router()` with 2 and 5 candidates under
`priority` / `cheapest` / `fastest` / `round-robin`), each timed iteration
runs a full lifecycle: `create` → `commands.run` → `files.write` →
`files.read` → `destroy`, with each op timed individually via
`performance.now()`.

Overhead is reported as **routed minus direct at the same latency**, per
p50/p95/p99, in microseconds for the 0ms cells. Both sides go through the
same `createSandboxClient` path (telemetry off), so the delta is what the
router's route ordering, stats bookkeeping, and handle wrapping cost.

### 2. Failover timing (`bench/failover.ts`)

Route `create` over `[failing A, healthy memory B]` for every combination of:

- failure: `fast-5xx` (immediate `Provider`/503, ambiguous), `hang` (sleeps
  `--hang-ms` then a `Timeout` error, ambiguous), `no-vm` (`QuotaExceeded`,
  proves no VM was created),
- `failover`: `safe` / `always` / `never`,
- `idempotencyKey`: absent / present.

The client is configured with `retry: { retries: 0 }` to isolate router policy:
with the default retry, a retried create re-enters the router with the same
idempotency key and the sticky-route map pins it to the route that failed
ambiguously. Health demotion is disabled (`unhealthyAfter: ∞`) so every
iteration attempts A first. The matrix records time-to-success on B, the
failover rate, and the surfaced error code per cell — including the cases that
deliberately do _not_ fail over (`safe` + ambiguous error + no key).

## Methodology and caveats

- **In-process fakes measure SDK overhead only.** `withLatency` sleeps on the
  adapter boundary; real providers add network I/O the bench does not model.
  Use the 0ms cells for "what does the router cost" and the 20/100ms cells for
  "how does that compare to provider latency".
- **0ms cells run sequentially** for clean microsecond numbers. Injected-latency
  cells run iterations with `--concurrency` (default 32) so the wall time stays
  sane; under concurrency the event loop adds contention to both sides, so
  small/negative deltas are jitter — the delta is a fixed cost independent of
  the injected latency. Lead with p50: it is the stable signal at 20/100ms
  latency under concurrency, where p95/p99 deltas are dominated by
  timer/event-loop jitter and can go negative without meaning the router
  got faster.
- **Warmup**: 100 unmeasured lifecycle iterations per 0ms cell (20 on
  injected-latency cells; actual counts are reported per cell) to reach
  steady JIT state and seed `fastest`'s latency stats before timing.
- **Cell order is shuffled** within each latency group by `--seed` (the
  `direct` baseline does not always run first), and a GC cycle runs
  between cells when `global.gc` is available.
- Iterations are per _op_ as well as per cell: each lifecycle iteration yields
  one sample per op, so 1500 iterations = 1500 samples per op per cell.
- `pnpm bench` runs against `src/` (via tsx), not `dist/` — the router code
  paths are identical, and it keeps the bench runnable without a build.
- Numbers vary with machine and load; each results file records the Node
  version, CPU, core count, memory, and commit SHA. Re-run on your own host
  before citing.

## Results

Committed runs live in `bench/results/` as `<date>-<sha>.json` (per-cell sample
summaries: n/mean/min/p50/p95/p99/max) and a matching `.md` with the tables.
