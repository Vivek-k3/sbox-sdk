/**
 * Runs the example end to end (the same `tsx failover.ts` a reader runs) so
 * the demo cannot rot: a change to the router's failover policy or its route
 * events fails here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { run } from "./failover.js";

const execFileAsync = promisify(execFile);
const dir = import.meta.dirname;

/** The four scenario blocks, split on their numbered titles. */
const blocks = (out: string): string[] => out.split(/\n(?=\d\. )/u).slice(1);

describe("failover example", () => {
  it("runs `pnpm start` end to end", async () => {
    const { stdout } = await execFileAsync(
      "pnpm",
      ["exec", "tsx", "failover.ts"],
      {
        cwd: dir,
        encoding: "utf-8",
        // Offline: ignore real providers set in the developer's shell.
        env: { ...process.env, BACKUP: "", PRIMARY: "" },
        timeout: 60_000,
      }
    );
    const [healthy, rejected, ambiguous, keyed] = blocks(stdout);
    expect(stdout).toContain(
      'primary: memory, backup: memory, failover: "safe"'
    );

    expect(healthy).toContain("success   primary");
    expect(healthy).toContain('on route "primary", echo: ok');
    expect(healthy).not.toContain("attempt   backup");

    // Unauthorized proves no VM was made: fail over.
    expect(rejected).toContain(
      "failure   primary: Unauthorized, failover: yes"
    );
    expect(rejected).toContain('on route "backup", echo: ok');

    // A timeout may have made a VM: "safe" refuses to try the backup.
    expect(ambiguous).toContain("failure   primary: Timeout, failover: no");
    expect(ambiguous).not.toContain("attempt   backup");
    expect(ambiguous).toContain("create failed: Timeout");

    // With an idempotencyKey the router may move on.
    expect(keyed).toContain("failure   primary: Timeout, failover: yes");
    expect(keyed).toContain('on route "backup", echo: ok');

    expect(stdout).toContain("cleanup: destroyed 3 of 3 sandboxes");
  }, 60_000);

  it("exports run() for in-process use", async () => {
    const lines: string[] = [];
    await run((line) => lines.push(line), {});
    expect(lines.filter((l) => l.includes("failover: no"))).toHaveLength(1);
  });
});
