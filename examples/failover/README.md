# Failover across providers

`router()` with `failover: "safe"` in front of a primary and a backup provider.
It prints every route event, and shows which failures move to the backup and which one "safe" refuses to retry.

From a fresh clone, install and build the SDK once, then run the example:

```bash
pnpm install
pnpm --filter sbox-sdk build
cd examples/failover
pnpm start
```

No accounts or keys: the primary outages come from `failing()` and both
providers are `memory()`.

## Output

```text
primary: memory, backup: memory, failover: "safe"

1. primary healthy
  selected  order: primary -> backup
  attempt   primary
  success   primary (1 ms)
  result    primary:pri_1 on route "primary", echo: ok

2. primary rejects the create (Unauthorized)
  selected  order: primary -> backup
  attempt   primary
  failure   primary: Unauthorized, failover: yes
  attempt   backup
  success   backup (0 ms)
  result    backup:bak_1 on route "backup", echo: ok

3. primary times out, no idempotencyKey
  selected  order: primary -> backup
  attempt   primary
  failure   primary: Timeout, failover: no
  result    create failed: Timeout ([sbox] [primary] create did not answer within 30s)
  why       a timeout does not prove the primary made no VM; trying the backup could leave two

4. primary times out, idempotencyKey set
  selected  order: primary -> backup
  attempt   primary
  failure   primary: Timeout, failover: yes
  attempt   backup
  success   backup (0 ms)
  result    backup:bak_2 on route "backup", echo: ok

cleanup: destroyed 3 of 3 sandboxes
```

## What it shows

1. **Healthy primary.** The router tries routes in declaration order
   (`strategy: "priority"`), so the primary serves the create. Sandbox ids
   carry the route name (`primary:pri_1`); `routeOf(id)` reads it back.
2. **`Unauthorized`.** The provider rejected the create, so no VM exists. The
   router moves to the backup. The same goes for `QuotaExceeded`,
   `NotSupported`, `Validation` and `ProviderNotFound`.
3. **`Timeout` without an `idempotencyKey`.** The create may have made a VM on
   the primary before the timeout. Trying the backup could leave two running,
   so "safe" stops and the create fails with the primary's error.
4. **`Timeout` with an `idempotencyKey`.** Passing a key tells the router a
   re-attempt is acceptable, so it moves to the backup. Adapters attach the
   key to the sandbox (a native idempotency token or a name derived from it),
   so a VM the timed-out create left behind can be found by that key.

The other modes: `failover: "always"` moves on after any error (and may orphan
a VM on an ambiguous timeout), `"never"` fails on the first error. The client
also retries retryable errors (`retry: { retries: 2 }` by default); this
example sets `retries: 0` so each router event prints once.

## Swap in real providers

```bash
pnpm add @e2b/code-interpreter @daytona/sdk   # the providers' own SDKs
E2B_API_KEY=... DAYTONA_API_KEY=... PRIMARY=e2b BACKUP=daytona pnpm start
```

`PRIMARY` and `BACKUP` take any adapter id (`e2b`, `daytona`, `vercel`,
`modal`, `docker`, ...). The real primary serves scenario 1 and the real backup
serves 2 and 4. The outages in 2 to 4 are still simulated with `failing()`.
`PRIMARY=docker BACKUP=docker` runs the same flow against local containers.

In your own code the swap is the candidate list:

```ts
router({ candidates: [e2b(), daytona({})], failover: "safe" });
```

## Files

| File               | Role                                                    |
| ------------------ | ------------------------------------------------------- |
| `failover.ts`      | The demo. `pnpm start` runs this                        |
| `load-provider.ts` | Loads `sbox-sdk/<id>` for `PRIMARY` / `BACKUP`          |
| `failover.test.ts` | Vitest e2e: runs `pnpm start` and asserts on the output |
