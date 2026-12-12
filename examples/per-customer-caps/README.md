# Per-customer spend caps

A fully local, offline demo of per-end-customer spend tracking and caps: tag
each sandbox with your app's customer id, estimate its spend, refuse new
sandboxes past a monthly cap, and get a signed webhook when a customer crosses
80% / 100% of that cap. No accounts, no keys: `pnpm start` runs it in
about a second.

From a fresh clone, install and build the SDK once, then run the example:

```bash
pnpm install
pnpm --filter sbox-sdk build
cd examples/per-customer-caps
pnpm start
```

## What it shows

- **An in-process gateway** (`gateway.ts`): the SDK's own
  `createGatewayHandler` (`sbox-sdk/cloud/server`) over a loopback HTTP
  server, in front of the `memory()` provider. Its `resolve` checks the API
  key and, on creates only, calls the budget layer's `enforceCreate`. A cap
  refuses _new_ sandboxes, never running ones.
- **A budget layer** (`budget.ts`): per-customerId estimated spend at a
  fixed fake rate ($0.36/hour → $0.0001/second) against a controllable clock,
  so a month of spend plays out in seconds. `acme`'s cap is $0 (a suspended
  customer); `beta`'s is $0.001. Crossing 80% or 100% of a cap POSTs a
  `budget.threshold` event to the webhook URL, signed exactly like sbox cloud
  signs it (`sbox-signature: t=<unix>,v1=<HMAC-SHA256 hex>` of `"<t>.<body>"`).
  Past the cap, creates throw `SandboxError` `code: "QuotaExceeded"`,
  `reason: "budget"`, `retryable: false`, the hosted error shape, message and
  all.
- **A webhook receiver** (`receiver.ts` + `verify.ts`): verifies the
  signature over the raw body, enforces the 300-second timestamp tolerance,
  and dedupes on event id. `verify.ts` is a drop-in verifier you can copy
  into a real endpoint.
- **A client script** (`caps.ts`): plain `createSandboxClient` +
  `cloud({ baseUrl, apiKey: "local", customerId })`, the same API you'd point
  at the real gateway. It shows `acme`'s create refused with
  `reason: "budget"`, `beta`'s create succeeding, a command running in a
  sandbox `acme` created _before_ the cap landed, and both webhooks verified.

## Detecting a refusal

Import `isBudgetError` from `sbox-sdk`. It is true only for a `QuotaExceeded`
error whose `reason` is `"budget"`, the shape the gateway puts on the wire for a
create past a spend cap. A rate limit is also `QuotaExceeded`, but it is
retryable and has no `reason`, so it is not matched:

```ts
import { isBudgetError } from "sbox-sdk";

try {
  await client.create();
} catch (error) {
  if (isBudgetError(error)) {
    // Retrying cannot help until the cap is raised or the month rolls over.
  } else {
    throw error;
  }
}
```

## Expected output

Ports and ids differ per run:

```text
gateway  http://127.0.0.1:50017  (memory provider, $0.36/h fake rate)
receiver http://127.0.0.1:50016  (verifies sbox-signature)
acme: created mem_1
acme: ran a command: hello from acme
acme: monthly budget set to $0.00
acme: create refused (QuotaExceeded, retryable: false)
      [sbox] [gateway] customer "acme" monthly budget reached ($0.00 of $0.00); raise it at https://platform.sbox-sdk.dev/~/customers
      wire: HTTP 429 {"error":{"code":"QuotaExceeded","message":"customer \"acme\" monthly budget reached ($0.00 of $0.00); raise it at https://platform.sbox-sdk.dev/~/customers","provider":"gateway","reason":"budget","retryable":false}}
beta: created mem_2
beta: monthly budget set to $0.001
beta: spent $0.0009 of $0.001 -> webhook budget.threshold evt_0c3738df82d68557 at 80% (signature verified)
beta: spent $0.0011 of $0.001 -> webhook budget.threshold evt_70565626589f31f5 at 100% (signature verified)
beta: create refused (QuotaExceeded, retryable: false)
acme: mem_1 still runs commands: still running
receiver: 2 verified deliveries, 0 rejected
cleanup: destroyed 2 of 2 sandboxes
```

## This is a simulation of sbox cloud

Everything here runs on your machine: the gateway, the provider, the clock,
and the billing math are all local stand-ins. The wire behavior is what
[sbox cloud](https://www.sbox-sdk.dev/cloud) does for real: tag creates with
`cloud({ customerId })`, get per-customer estimated spend and monthly caps,
the same `QuotaExceeded` / `reason: "budget"` refusal shape, and the same
signed `budget.threshold` webhooks, backed by real compute. You bring your
own provider keys; providers bill you directly.

## Files

| File           | Role                                                             |
| -------------- | ---------------------------------------------------------------- |
| `caps.ts`      | The demo client: `pnpm start` runs this                          |
| `gateway.ts`   | HTTP server wrapping `createGatewayHandler` + budget enforcement |
| `budget.ts`    | Spend ledger, caps, threshold alerts, webhook signing            |
| `receiver.ts`  | Local webhook endpoint                                           |
| `verify.ts`    | `sbox-signature` verification + delivery dedupe (copyable)       |
| `caps.test.ts` | Vitest e2e: runs `pnpm start` and asserts on the output          |
