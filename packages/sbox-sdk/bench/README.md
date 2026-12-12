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
`--no-write`. Paired cells always run in a full bench; use `--no-paired` to
skip them, or `--paired` to run only them. Paired-specific flags:
`--paired-iterations N` (default 1000), `--paired-warmup N` (default 100),
`--paired-latency N` (default 20), `--paired-concurrency a,b,c` (default
`8,32,64`).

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

### 2. Paired concurrency overhead (`bench/paired.ts`)

The unpaired injected-latency cells compare p-quantiles of two blocks run at
different times, so a fast or slow event-loop block moves every op in that
cell together. The paired section removes that baseline shift: each worker
starts a direct and routed lifecycle back to back in the same event loop,
flipping the start order every iteration, and each sample is the
routed-minus-direct difference within one iteration. Starting both before
awaiting either avoids a large first/second position artifact under timer
contention. It reports mean and p50 deltas for `create`, `exec`
and `destroy` at concurrency 8, 32 and 64, for `router()` with 2 and 5
candidates. The router uses `priority`; both sides use the memory provider
with the same injected latency.

### 3. Failover timing (`bench/failover.ts`)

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

## Live providers (`bench/live.ts`)

The in-process harness above never contacts a provider. `bench/live.ts` is a
small companion that does. For each provider whose credentials are in the
environment it times a short lifecycle (`create`, `echo bench`, `destroy`)
three ways, in a rotating order so drift hits all three:

- **direct**: `createSandboxClient({ provider })`
- **routed**: `router({ candidates: [provider] })`, one candidate
- **failover**: `router([A, provider])` where A is an in-process stub that fails
  every create with an immediate 503 and an `idempotencyKey` is set. The time
  is create-to-success on the real provider.

Client retry and telemetry are off. Sandboxes use each provider's default size.
Results from one run are in [`RESULTS.md`](./RESULTS.md).

> **Cost warning.** This creates real sandboxes on your accounts and they are
> billable. Each iteration creates 3 per provider, plus the warmup ones. The
> default (8 iterations, 1 warmup, 4 providers) creates up to 100. Run
> `--dry-run` first.

```sh
pnpm bench:live -- --dry-run                       # print the plan, create nothing
pnpm bench:live -- --providers e2b --iterations 3  # a small first run
pnpm bench:live -- --iterations 8 --out /tmp/live.json
pnpm bench:live -- --sweep-only --run-id <id>      # clean up a run that was interrupted
```

Flags: `--providers e2b,daytona,modal,vercel` (default all), `--iterations N`
(default 8), `--warmup N` (default 1), `--out FILE`, `--run-id ID` (default
`bench-<timestamp>`; 3 to 63 characters of letters, digits, `.`, `_`, `-`),
`--dry-run`, `--yes`, `--sweep-only` (needs an explicit `--run-id`).

### Credentials

Credentials are read only from environment variables. A provider whose
variables are missing is skipped, not an error.

| provider | environment variables                                                                       |
| -------- | ------------------------------------------------------------------------------------------- |
| e2b      | `E2B_API_KEY`                                                                               |
| daytona  | `DAYTONA_API_KEY` (optional `DAYTONA_TARGET`)                                               |
| modal    | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` (optional `MODAL_APP_NAME`, default `sbox-sdk-live`) |
| vercel   | `VERCEL_OIDC_TOKEN`, or `VERCEL_TOKEN` with `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`        |

The script never prints a credential. If a credential value appears inside a
provider error message it is replaced with `[redacted]` before the message is
logged or written to `--out`. Sandbox ids are never written either, only counts.

### Cost guard

The guard works on the **total** number of sandboxes a run would create, not on
any one flag. Each provider that will run creates `warmup + 3 x iterations`
sandboxes (direct, routed and failover), and the guard sums that over every
selected provider whose credentials are present. A run over **40 sandboxes in
total** is refused unless you pass `--yes`. So `--iterations 8 --warmup 1` is
25 sandboxes and is accepted for one provider, but is 50 and refused for two,
while `--iterations 1 --warmup 500` is refused however few providers you pick.

`--warmup` is also capped at 5 per provider. That cap is a hard limit: `--yes`
does not lift it, because more than a few warmup sandboxes add no information.

`--dry-run` reports the per-provider and total sandbox counts and whether a real
run would be refused, without contacting any provider. A sweep-only run creates
nothing and is never refused.

### Cleanup behaviour

- Every sandbox is tagged `sbox-bench=<run id>` and has a 10 minute max-age as a
  backstop where the provider supports it.
- Each sandbox is destroyed in a `finally` right after its lifecycle. A failed
  timed destroy is retried untimed so the sandbox does not leak.
- After each provider, also after an error or Ctrl-C, a sweep lists the account,
  destroys only sandboxes whose tag equals this run id, then lists again. It
  reports counts: tagged found, destroyed, still remaining. Untagged sandboxes
  and other runs' sandboxes are never touched.
- Ctrl-C stops after the current sandbox and then sweeps. A second Ctrl-C exits
  at once. Use `--sweep-only --run-id <id>` afterwards to finish cleanup.
- Some providers keep listing a sandbox for a short time after it is destroyed,
  so a re-list straight after the sweep can show leftovers that a later sweep
  shows are gone. This sweep relies on the provider returning sandbox metadata
  from `list()`. If a provider does not, the sweep finds nothing, so check the
  provider dashboard after a run.

## Methodology and caveats

- **In-process fakes measure SDK overhead only.** `withLatency` sleeps on the
  adapter boundary; real providers add network I/O the bench does not model.
  Use the 0ms cells for "what does the router cost" and the 20/100ms cells for
  "how does that compare to provider latency".
- **0ms cells run sequentially** for clean microsecond numbers. Injected-latency
  cells run iterations with `--concurrency` (default 32) so the wall time stays
  sane. Their routed-minus-direct deltas compare separate blocks, so a few
  hundred µs either way — including a run where all routed cells land on one
  side of zero — is baseline sampling noise. Use the paired cells for router
  cost under concurrency; the unpaired injected-latency cells only show that
  router cost is invisible next to provider latency.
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
[`RESULTS.md`](./RESULTS.md) summarizes the 2026-12-12 run, including the live
provider run.
