# Benchmark results, 2026-12-12

This file records one run of the in-process harness (`pnpm bench`) and one run of the live provider script (`pnpm bench:live`). Both are small. Read the caveats before quoting a number. Nothing here ranks providers.

## Summary

- **Router cost in process: about 4 to 10 µs added to `create` at the p50 sequentially.** Added cost to `exec` is 0 to 1 µs and to `destroy` is under 1 µs. This holds across all 8 router configs (2 or 5 candidates, 4 strategies) at 0 ms injected latency, with 1500 iterations per cell. The direct adapter `create` on the in-memory provider costs 12 µs at the p50.
- **Paired concurrency measurement: `create` costs 15 to 57 µs at the p50.** That range covers concurrency 8, 32 and 64 with 2 and 5 candidates at 20 ms injected latency. `exec` and `destroy` stayed within 4 µs of zero on both mean and p50. The `create` mean reached 211 µs because rare timer-batch tails dominate it; the p50 is the useful per-call figure.
- **Router cost against live providers: not resolvable.** With 8 iterations per mode, from one laptop in India, the routed-minus-direct medians range from −560 ms to +3 ms, with sign and size driven by noise, and every range spans zero (for every operation on every provider tested). Network jitter of hundreds of milliseconds is far larger than a cost that is microseconds in process. This run can neither show that the router adds live latency nor show that it adds none.
- **Failover against live providers: 8 of 8 succeeded on each provider tested.** Failover means the first candidate failed fast with a 503 and the create then succeeded on the real provider. Its extra time over a direct create is also inside the noise.
- **Vercel Sandbox was not run.** The Vercel OIDC token had expired, so `verify()` failed and zero Vercel sandboxes were created.

## Environment

|                              |                                                                                                                                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine                      | Apple M5 Pro, 18 cores, 48 GB, darwin/arm64, kernel 27.2.0                                                                                                                                                                                                |
| Node                         | v26.5.0                                                                                                                                                                                                                                                   |
| Network                      | Laptop in India. Connection type was not recorded.                                                                                                                                                                                                        |
| Provider regions             | Not set, so each provider used its default. Where the sandboxes ran is unknown.                                                                                                                                                                           |
| In-process harness           | Unpaired run: PR #62 head `4f216f0`. Paired run: `6612944`, this branch rebased on the paired-mode commit `d8bbd0a`                                                                                                                                       |
| Live script                  | `bench/live.ts` as of commit `1348197`. This PR adds safety features to it (dry run, cost guard, redaction, guaranteed cleanup). The timing code is unchanged, but the hardened script was not re-run, because that would create more billable sandboxes. |
| Date                         | 2026-12-12                                                                                                                                                                                                                                                |
| In-process seed (cell order) | 12122026                                                                                                                                                                                                                                                  |
| Live run id                  | `bench-20261212`                                                                                                                                                                                                                                          |
| Telemetry                    | Off on every client                                                                                                                                                                                                                                       |

## Reproduce

Check out this branch, then:

```sh
pnpm install && pnpm --filter sbox-sdk build
cd packages/sbox-sdk

# 1. In-process router overhead, paired concurrency cells and failover matrix.
#    No credentials. About 6 minutes.
pnpm bench -- --seed 12122026 --out /tmp/bench-out

# 1a. Paired concurrency cells only. About 30 seconds.
pnpm bench -- --paired --seed 12122026 --out /tmp/bench-out

# 2. Live providers. Creates real, billable sandboxes. Look at the plan first.
#    Set the variables for the providers you want (see README.md in this folder).
pnpm bench:live -- --dry-run
pnpm bench:live -- --iterations 8 --warmup 1 --run-id my-run --out /tmp/bench-out/live.json
# More than 40 sandboxes in total (3 providers x 25 = 75, as in the 2026-12-12 run)
# is refused unless you also pass --yes. See "Cost guard" in README.md.

# 3. Check for leftovers from a run id. This destroys only sandboxes tagged with it.
pnpm bench:live -- --providers e2b,daytona,modal --sweep-only --run-id my-run
```

The full 2026-12-12 live run created 75 sandboxes (25 per provider, 3 providers), plus 3 in an earlier one-iteration E2B smoke test, for 78 in total.

## Raw data

The numbers in this file come from these three files. They hold only counts, timings in milliseconds, provider names, the run id, hardware and Node version, and timestamps. No credentials, URLs, account identifiers or sandbox ids are present (checked before committing).

- [`results/2026-12-12/inprocess.json`](results/2026-12-12/inprocess.json): the unpaired in-process harness, overhead and failover cells plus run metadata.
- [`results/2026-12-12/paired.json`](results/2026-12-12/paired.json): the paired concurrency run plus run metadata.
- [`results/2026-12-12/live.json`](results/2026-12-12/live.json): the live run (`live`, with per-iteration samples for each provider and mode) and the later re-sweep of the same run id (`liveSweepAfterRun`), which is the "re-sweep" column in Cleanup below.

## Part 1: in-process router overhead

The methodology is in [README.md](./README.md). In short, the provider is `memory()` wrapped in `withLatency`, so no network is involved. In the unpaired cells each iteration is `create`, `commands.run`, `files.write`, `files.read`, `destroy`. Overhead is routed minus direct at the same injected latency. There were 1500 timed iterations per cell, with 100 warmup iterations at 0 ms and 20 at 20 ms and 100 ms. Cells at 0 ms run sequentially, and cell order is shuffled by the seed.

Direct adapter, absolute p50 / p95 in µs: `create` 12 / 35, `exec` 9 / 31, `destroy` 1 / 2.

Unpaired router overhead at 0 ms, p50 / p95 in µs (routed minus direct). A negative p95 is jitter, not a faster router.

| config                | create  | exec    | destroy |
| --------------------- | ------- | ------- | ------- |
| router priority x2    | 4 / 8   | 1 / 3   | 0 / 1   |
| router cheapest x2    | 4 / -14 | 0 / -20 | 0 / -1  |
| router fastest x2     | 4 / -6  | 1 / -12 | 0 / 0   |
| router round-robin x2 | 4 / -14 | 1 / -19 | 0 / 0   |
| router priority x5    | 10 / 16 | 1 / -8  | 0 / 0   |
| router cheapest x5    | 4 / 9   | 1 / 2   | 0 / 1   |
| router fastest x5     | 5 / 20  | 1 / 13  | 0 / 1   |
| router round-robin x5 | 5 / -9  | 1 / -14 | 0 / 0   |

In the unpaired 20 ms and 100 ms cells at concurrency 32, the `create` p50 delta was 114 to 633 µs across configs. Those cells compare p50s of two roughly 4 s blocks run at different times. Per-block event-loop conditions move every measured window by roughly ±0.5 ms, and the direct baseline is a single block, so deltas of a few hundred µs — including this run, where all routed `create` cells landed positive — are baseline sampling noise, not router cost.

### Paired concurrency overhead

The paired run interleaves direct and routed lifecycles in one event loop. Each worker starts the two calls back to back, with the start order flipped every iteration, and each sample is the routed-minus-direct difference within that iteration. There were 1000 timed iterations per cell after 100 warmup iterations, with 20 ms injected latency, `router priority`, seed 12122026, machine Apple M5 Pro, Node v26.5.0, on 2026-12-12.

| concurrency | candidates | create mean/p50 Δµs | exec mean/p50 Δµs | destroy mean/p50 Δµs |
| ----------- | ---------- | ------------------- | ----------------- | -------------------- |
| 8           | 2          | 44 / 25.8           | 1.6 / 0.7         | 2.5 / 0.6            |
| 8           | 5          | 68.5 / 57.4         | 3.1 / 1.1         | 1.1 / 1.1            |
| 32          | 2          | 65.9 / 24.2         | -1.6 / 0.5        | 0.8 / 0.7            |
| 32          | 5          | 127 / 38.7          | 0.1 / 0.9         | 0.2 / 0.8            |
| 64          | 2          | 197 / 41.3          | 3.5 / 0.9         | -2.7 / 0.8           |
| 64          | 5          | 211 / 15            | 1.6 / 0.5         | 1.2 / 0.5            |

The paired `create` p50 is 15 to 57 µs. `exec` and `destroy` are within 4 µs of zero on mean and p50. The `create` means are larger because rare event-loop tails still land in some paired subtractions; p95 reaches milliseconds at concurrency 64. The mean describes those tails, not the usual per-call cost. Use the p50 for the per-call figure. Treat the 0 ms cells as the router-cost figure; quote the unpaired injected-latency cells only as "router cost is invisible next to provider latency".

### In-process failover timing

Provider A fails and provider B is healthy. The hang is 50 ms. Time to success on B:

| failure  | failover mode | idempotency key | fails over | p50 time to success |
| -------- | ------------- | --------------- | ---------- | ------------------- |
| fast-5xx | safe          | no              | 0%         | n/a                 |
| fast-5xx | safe          | yes             | 100%       | 39 µs               |
| fast-5xx | always        | no              | 100%       | 34 µs               |
| fast-5xx | always        | yes             | 100%       | 29 µs               |
| fast-5xx | never         | no              | 0%         | n/a                 |
| fast-5xx | never         | yes             | 0%         | n/a                 |
| hang     | safe          | no              | 0%         | n/a                 |
| hang     | safe          | yes             | 100%       | 52.1 ms             |
| hang     | always        | no              | 100%       | 52.1 ms             |
| hang     | always        | yes             | 100%       | 52.0 ms             |
| hang     | never         | no              | 0%         | n/a                 |
| hang     | never         | yes             | 0%         | n/a                 |
| no-vm    | safe          | no              | 100%       | 48 µs               |
| no-vm    | safe          | yes             | 100%       | 36 µs               |
| no-vm    | always        | no              | 100%       | 32 µs               |
| no-vm    | always        | yes             | 100%       | 29 µs               |
| no-vm    | never         | no              | 0%         | n/a                 |
| no-vm    | never         | yes             | 0%         | n/a                 |

Mode `safe` does not fail over after an ambiguous error (a 503 or a timeout) unless an idempotency key is present. It does fail over after a definite no-VM error such as `QuotaExceeded`. Mode `never` never fails over. A fast error costs tens of microseconds to fail over. A hang costs the hang timeout.

## Part 2: live providers

Per provider there was 1 unmeasured warmup lifecycle, then 8 iterations. Each iteration ran three lifecycles (create, `echo bench`, destroy) in a rotating order so drift hits all three:

- **direct**: `createSandboxClient({ provider })`
- **routed**: `router({ candidates: [provider] })`, one candidate
- **failover**: `router([A, provider])`, where A is an in-process stub that fails every create with an immediate 503 and an `idempotencyKey` is set. Time is create-to-success on the real provider.

Client retry was off. Sandbox size was each provider's default, because E2B rejected an explicit `size` on this plan. All sandboxes were tagged `sbox-bench=bench-20261212`, had a 10 minute max-age, and were destroyed in a `finally`.

### Routed minus direct

Paired difference per iteration in milliseconds, shown as median (min to max). With n=8 the range is the honest summary and a p95 is just the maximum.

| provider | create             | exec                 | destroy            |
| -------- | ------------------ | -------------------- | ------------------ |
| daytona  | -19 (-460 to +337) | -38 (-639 to +655)   | -82 (-295 to +192) |
| e2b      | -30 (-256 to +75)  | +3 (-188 to +133)    | -12 (-231 to +20)  |
| modal    | -77 (-507 to +182) | -560 (-1387 to +484) | -37 (-289 to +183) |

Every range spans zero. The medians are negative more often than not, but the router cannot be faster than a direct call, so this is noise (and drift between runs of different sandboxes), not a speedup. **At n=8 from one laptop in India, the live routed-minus-direct difference is unresolvable within noise.** The in-process result in Part 1 is the only measurement here that can see a microsecond-scale cost.

### Failover

| provider | failover served by the real provider | failures |
| -------- | ------------------------------------ | -------- |
| daytona  | 8/8                                  | 0        |
| e2b      | 8/8                                  | 0        |
| modal    | 8/8                                  | 0        |
| vercel   | not run                              | not run  |

Failover minus direct for `create`, median (min to max) in ms: daytona -24 (-412 to +747), e2b -5 (-350 to +358), modal -52 (-185 to +754). These are inside the noise as well. Modal `create` times are bimodal (about 500 ms and about 1000 ms), so with n=8 an unpaired p50 can differ between modes by several hundred milliseconds from sampling alone. That is not a failover cost.

### Vercel

Not run. `verify()` failed because the Vercel OIDC token had expired (it expired at 08:10Z and the Vercel step ran at 09:57Z), and the SDK could not get credentials from the OIDC context. Zero Vercel sandboxes were created. Refreshing the token needs the account owner's Vercel login.

### Cleanup

Counts only. After each provider the script lists the account, destroys sandboxes tagged with this run, and lists again. Modal and Daytona keep listing sandboxes for a short time after they are destroyed, so the in-run re-list for Modal was not zero even though every timed destroy had succeeded. A re-sweep after a pause confirmed zero.

| provider | created | tagged found in sweep | destroyed by sweep | tagged remaining (in run) | tagged remaining (re-sweep) |
| -------- | ------- | --------------------- | ------------------ | ------------------------- | --------------------------- |
| daytona  | 25      | 1                     | 0                  | 0                         | 0                           |
| e2b      | 25      | 0                     | 0                  | 0                         | 0                           |
| modal    | 25      | 10                    | 10                 | 7                         | 0                           |
| vercel   | 0       | n/a                   | n/a                | n/a                       | n/a                         |

In the earlier E2B smoke test, a transient network error left 1 sandbox undestroyed. The sweep found it and destroyed it, and 0 remained.

## Caveats

- **Small n.** There are 8 measured iterations per mode per provider. Medians are rough.
- **One laptop in India.** Round trips to US-hosted control planes dominate every live number. Exec times of 0.5 to 2.5 s and `create` medians of 0.5 to 1.0 s are mostly network and provider work, not SDK work. Another region will give different numbers.
- **Live runs cannot resolve a sub-millisecond router cost.** Only the in-process runs can. The two parts are consistent with each other (microseconds in process, invisible in live noise) but they are different measurements.
- **Not a provider comparison.** This was one run with default sizes, default regions, different warm-cache states per provider, and 3 of 4 providers. No provider-versus-provider claim should be made from it, so the absolute live timings are not tabulated here.
- **Vercel Sandbox is missing** because the OIDC token had expired.
- **The failover stub is not a real outage.** In the live runs, A is a local stub that fails instantly. A real provider outage such as a slow hang would cost the timeout, as the `hang` rows in Part 1 show.
- **Unpaired injected-latency cells are baseline samples, not router-cost measurements.** They compare p50s of separate roughly 4 s blocks. Per-block event-loop conditions move every measured window by roughly ±0.5 ms, and one fast or slow direct block makes all routed comparisons share a sign. The paired cells are the right concurrency measurement; even there, rare event-loop tails dominate the `create` mean, so use the p50 for the per-call figure.
- **Telemetry was off**, so these numbers describe the SDK without telemetry.
- **Cleanup depends on `list()` returning metadata.** If a provider does not return the tag, the sweep cannot see its sandboxes. For the providers in this run it did.
