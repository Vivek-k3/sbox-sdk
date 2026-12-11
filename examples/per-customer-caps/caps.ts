/**
 * Per-customer sandbox spend caps, end to end and fully offline: an
 * in-process gateway (the SDK's own `createGatewayHandler` over loopback
 * HTTP, backed by the in-memory provider) tags each create with the app's
 * end-customer id, estimates spend from sandbox lifetime, and refuses
 * creates past a monthly cap — while signed `budget.threshold` webhooks go
 * to a local receiver. See README.md.
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

import { SandboxError, createSandboxClient } from "sbox-sdk";
import type { Sandbox } from "sbox-sdk";
import { cloud } from "sbox-sdk/cloud";

import {
  RATE_USD_PER_HOUR,
  createBudgets,
  createClock,
  money,
} from "./budget.js";
import { startGateway } from "./gateway.js";
import { startReceiver } from "./receiver.js";

const API_KEY = "local";
/** beta's monthly cap: 10 sandbox-seconds at the fake rate. */
const BETA_CAP_USD = 0.001;

/**
 * A create the gateway refused because a spend cap was reached. The hosted
 * error carries `reason: "budget"`; until the SDK exposes it (and the
 * `isBudgetError` helper), a non-retryable QuotaExceeded is the tell — rate
 * limits are QuotaExceeded too, but retryable.
 */
const isBudgetError = (err: unknown): err is SandboxError =>
  err instanceof SandboxError &&
  err.code === "QuotaExceeded" &&
  ((err as { reason?: string }).reason === "budget" || !err.retryable);

export const run = async (log: (line: string) => void): Promise<void> => {
  const clock = createClock();
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  const receiver = await startReceiver(secret);
  const budgets = createBudgets({
    clock,
    webhook: { secret, url: receiver.url },
  });
  const gateway = await startGateway({ apiKey: API_KEY, budgets });

  const sandboxes: Sandbox[] = [];
  const clientFor = async (customerId: string) =>
    createSandboxClient({
      // One client per end customer: creates are tagged `sbox-customer`.
      provider: await cloud({
        apiKey: API_KEY,
        baseUrl: gateway.url,
        customerId,
      }),
      telemetry: false,
    });

  try {
    log(
      `gateway  ${gateway.url}  (memory provider, $${RATE_USD_PER_HOUR}/h fake rate)`
    );
    log(`receiver ${receiver.url}  (verifies sbox-signature)`);

    const acme = await clientFor("acme");
    const beta = await clientFor("beta");

    // acme, before its cap exists.
    const a1 = await acme.create();
    sandboxes.push(a1);
    log(`acme: created ${a1.id}`);
    const first = await a1.commands.run("echo hello from acme");
    log(`acme: ran a command: ${first.stdout.trim()}`);

    // An operator (or the end customer) sets a $0 monthly budget.
    budgets.setCap("acme", 0);
    log(`acme: monthly budget set to ${money(0)}`);

    try {
      await acme.create();
      log("acme: create unexpectedly succeeded");
    } catch (error) {
      if (!isBudgetError(error)) {
        throw error;
      }
      log(
        `acme: create refused (${error.code}, retryable: ${error.retryable})`
      );
      log(`      ${error.message}`);
    }

    // The refusal on the wire: HTTP 429 + reason "budget" in the body.
    const wire = await fetch(`${gateway.url}/v1/sandboxes`, {
      body: JSON.stringify({ spec: {} }),
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "sbox-customer": "acme",
      },
      method: "POST",
    });
    log(`      wire: HTTP ${wire.status} ${await wire.text()}`);

    // A different end customer is unaffected by acme's cap.
    const b1 = await beta.create();
    sandboxes.push(b1);
    log(`beta: created ${b1.id}`);
    budgets.setCap("beta", BETA_CAP_USD);
    log(`beta: monthly budget set to ${money(BETA_CAP_USD)}`);

    // Time passes (simulated): beta's spend crosses 80% of its cap.
    clock.advance(9);
    budgets.tick();
    await budgets.flush();
    const at80 = receiver.events.at(-1);
    log(
      `beta: spent ${money(at80?.data.spentUsd as number)} of ${money(BETA_CAP_USD)} -> webhook ${at80?.type} ${at80?.id} at ${at80?.data.threshold}% (signature verified)`
    );

    clock.advance(2);
    budgets.tick();
    await budgets.flush();
    const at100 = receiver.events.at(-1);
    log(
      `beta: spent ${money(at100?.data.spentUsd as number)} of ${money(BETA_CAP_USD)} -> webhook ${at100?.type} ${at100?.id} at ${at100?.data.threshold}% (signature verified)`
    );

    // beta is now over cap too: its next create is refused.
    try {
      await beta.create();
      log("beta: create unexpectedly succeeded");
    } catch (error) {
      if (!isBudgetError(error)) {
        throw error;
      }
      log(
        `beta: create refused (${error.code}, retryable: ${error.retryable})`
      );
    }

    // A cap never stops a running sandbox.
    const still = await a1.commands.run("echo still running");
    log(`acme: ${a1.id} still runs commands: ${still.stdout.trim()}`);

    log(
      `receiver: ${receiver.events.length} verified deliveries, ${receiver.rejected} rejected`
    );
  } finally {
    const results = await Promise.allSettled(sandboxes.map((s) => s.destroy()));
    const failed = results.filter((r) => r.status === "rejected").length;
    log(
      `cleanup: destroyed ${sandboxes.length - failed} of ${sandboxes.length} sandboxes`
    );
    await gateway.close();
    await receiver.close();
  }
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await run((line) => console.log(line));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
