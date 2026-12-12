/**
 * Runs the example end to end (the same `tsx caps.ts` a reader runs) so the
 * demo cannot rot: a refactor that breaks the gateway wire, the budget
 * refusal or the webhook signature fails here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { money, signWebhook, thresholdFor } from "./budget.js";
import { verifySignature } from "./verify.js";

const execFileAsync = promisify(execFile);
const dir = import.meta.dirname;

describe("per-customer-caps example", () => {
  it("runs `pnpm start` end to end", async () => {
    const { stdout } = await execFileAsync("pnpm", ["exec", "tsx", "caps.ts"], {
      cwd: dir,
      encoding: "utf-8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 120_000,
    });
    // The capped customer's create is refused; another customer's is not.
    expect(stdout).toContain(
      "acme: create refused (QuotaExceeded, retryable: false)"
    );
    expect(stdout).toContain('"reason":"budget"');
    expect(stdout).toContain("beta: created mem_");
    // A cap never stops a running sandbox.
    expect(stdout).toContain("still runs commands: still running");
    // Both thresholds arrived, signed.
    expect(stdout).toContain("budget.threshold evt_");
    expect(stdout).toContain("at 80% (signature verified)");
    expect(stdout).toContain("at 100% (signature verified)");
    expect(stdout).toContain("2 verified deliveries, 0 rejected");
    expect(stdout).toContain("destroyed 2 of 2 sandboxes");
  }, 120_000);
});

describe("verifySignature", () => {
  const secret = "whsec_test";
  const body = JSON.stringify({ id: "evt_1", type: "budget.threshold" });
  const t = Math.floor(Date.now() / 1000);

  it("accepts a valid signature, rejects tampering and stale timestamps", () => {
    const header = signWebhook(secret, body, t);
    expect(verifySignature(body, header, secret)).toBe(true);
    expect(verifySignature(`${body} `, header, secret)).toBe(false);
    expect(verifySignature(body, header, "whsec_wrong")).toBe(false);
    expect(
      verifySignature(body, signWebhook(secret, body, t - 301), secret)
    ).toBe(false);
    expect(verifySignature(body, "t=,v1=", secret)).toBe(false);
  });
});

describe("budget helpers", () => {
  it("thresholdFor: 80 at four fifths, 100 at the cap, $0 never alerts", () => {
    expect(thresholdFor(0.79, 1)).toBeNull();
    expect(thresholdFor(0.8, 1)).toBe(80);
    expect(thresholdFor(1, 1)).toBe(100);
    expect(thresholdFor(0, 0)).toBeNull();
  });

  it("money keeps sub-cent spend readable", () => {
    expect(money(0)).toBe("$0.00");
    expect(money(0.0009)).toBe("$0.0009");
    expect(money(10.456)).toBe("$10.46");
  });
});
