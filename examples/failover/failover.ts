/**
 * `router()` with `failover: "safe"` across a primary and a backup provider.
 * Four creates, each printing the router's events:
 *
 * 1. the primary is healthy and serves the create;
 * 2. the primary rejects the create (`Unauthorized`), which proves no VM was
 *    made, so the router moves to the backup;
 * 3. the primary times out with no `idempotencyKey`: a VM may exist on the
 *    primary, so "safe" refuses to try the backup and the create fails;
 * 4. the same timeout with an `idempotencyKey`: the router may move on.
 *
 * Offline by default (`memory()` and `failing()`). `PRIMARY=e2b BACKUP=daytona`
 * uses real providers; the outages in 2 to 4 are still simulated with
 * `failing()`, so only the healthy create in 1 and the backup are real.
 */
import { pathToFileURL } from "node:url";

import { SandboxError, createSandboxClient } from "sbox-sdk";
import type { Sandbox, SandboxProvider } from "sbox-sdk";
import { routeOf, router } from "sbox-sdk/router";
import type { RouteEvent } from "sbox-sdk/router";
import { failing, memory } from "sbox-sdk/testing";

import { loadProvider } from "./load-provider.js";

type Log = (line: string) => void;

/** Docker ids are 64 hex chars; keep the log readable. */
const short = (id: string): string =>
  id.length > 32 ? `${id.slice(0, 32)}...` : id;

const describeEvent = (e: RouteEvent): string => {
  switch (e.type) {
    case "selected": {
      return `selected  order: ${e.order.join(" -> ")}`;
    }
    case "attempt": {
      return `attempt   ${e.route}`;
    }
    case "success": {
      return `success   ${e.route} (${e.ms} ms)`;
    }
    case "failure": {
      return `failure   ${e.route}: ${e.error.code}, failover: ${e.failover ? "yes" : "no"}`;
    }
    default: {
      return "unknown event";
    }
  }
};

/** A primary that is down in a specific way. */
const outage = (code: "Unauthorized" | "Timeout"): SandboxProvider =>
  failing({
    error: new SandboxError(
      code,
      code === "Unauthorized"
        ? "invalid API key"
        : "create did not answer within 30s",
      { provider: "primary", retryable: code === "Timeout" }
    ),
    name: "primary",
  });

export const run = async (
  log: Log,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> => {
  const primary = env.PRIMARY
    ? await loadProvider(env.PRIMARY)
    : memory({ idPrefix: "pri" });
  const backup = env.BACKUP
    ? await loadProvider(env.BACKUP)
    : memory({ idPrefix: "bak" });
  log(
    `primary: ${env.PRIMARY || "memory"}, backup: ${env.BACKUP || "memory"}, failover: "safe"`
  );

  const sandboxes: Sandbox[] = [];
  const scenario = async (
    title: string,
    primaryProvider: SandboxProvider,
    spec: { idempotencyKey?: string } = {}
  ): Promise<void> => {
    log("");
    log(title);
    const client = createSandboxClient({
      provider: router({
        candidates: [
          { name: "primary", provider: primaryProvider },
          { name: "backup", provider: backup },
        ],
        failover: "safe",
        onRoute: (e) => log(`  ${describeEvent(e)}`),
      }),
      // No client-level retries, so each router event shows up once.
      retry: { retries: 0 },
      telemetry: false,
    });
    try {
      const sandbox = await client.create(spec);
      sandboxes.push(sandbox);
      const { stdout } = await sandbox.commands.run("echo ok");
      log(
        `  result    ${short(sandbox.id)} on route "${routeOf(sandbox)?.route}", echo: ${stdout.trim()}`
      );
    } catch (error) {
      if (!(error instanceof SandboxError)) {
        throw error;
      }
      log(`  result    create failed: ${error.code} (${error.message})`);
    }
  };

  try {
    await scenario("1. primary healthy", primary);
    await scenario(
      "2. primary rejects the create (Unauthorized)",
      outage("Unauthorized")
    );
    await scenario(
      "3. primary times out, no idempotencyKey",
      outage("Timeout")
    );
    log(
      "  why       a timeout does not prove the primary made no VM; trying the backup could leave two"
    );
    await scenario(
      "4. primary times out, idempotencyKey set",
      outage("Timeout"),
      {
        idempotencyKey: "job-42",
      }
    );
  } finally {
    const results = await Promise.allSettled(sandboxes.map((s) => s.destroy()));
    const failed = results.filter((r) => r.status === "rejected").length;
    log("");
    log(
      `cleanup: destroyed ${sandboxes.length - failed} of ${sandboxes.length} sandboxes`
    );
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
