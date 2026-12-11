/**
 * Runs the example end to end (the same `tsx swap.ts` a reader runs): the
 * script must give the same results on every local provider. On a machine
 * with a Docker daemon (GitHub's Ubuntu runners have one) that compares
 * memory against a real container; without one it runs memory only.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { createSandboxClient } from "sbox-sdk";
import { memory } from "sbox-sdk/memory";
import { describe, expect, it } from "vitest";

import { run, script } from "./swap.js";

const execFileAsync = promisify(execFile);
const dir = import.meta.dirname;

describe("provider-swap example", () => {
  it("runs `pnpm start` end to end", async () => {
    const { stdout } = await execFileAsync("pnpm", ["exec", "tsx", "swap.ts"], {
      cwd: dir,
      encoding: "utf-8",
      // Local providers only, whatever the developer's shell sets.
      env: { ...process.env, SBOX_PROVIDER: "" },
      timeout: 180_000,
    });
    expect(stdout).toMatch(/^providers: memory/mu);
    expect(stdout).toMatch(/^echo\s+hello/mu);
    expect(stdout).toMatch(/^exit code\s+3/mu);
    expect(stdout).toMatch(/^write, then cat\s+written by sbox/mu);
    expect(stdout).not.toContain("identical across 2 providers: no");
  }, 180_000);

  it("SBOX_PROVIDER picks the providers", async () => {
    const lines: string[] = [];
    const { identical, providers } = await run((l) => lines.push(l), {
      SBOX_PROVIDER: "memory",
    });
    expect(providers).toEqual(["memory"]);
    expect(identical).toBe(true);
  });

  it("script() returns the expected values on memory()", async () => {
    const client = createSandboxClient({
      provider: memory(),
      telemetry: false,
    });
    const sandbox = await client.create();
    expect(await script(sandbox)).toEqual({
      echo: "hello",
      "env + cwd": "hi /tmp/sbox-swap",
      "exit code": "3",
      "list dir": "note.txt",
      stderr: "oops",
      "write, then cat": "written by sbox",
    });
    await sandbox.destroy();
  });
});
