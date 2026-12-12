/**
 * Runs the example end to end (the same `tsx swap.ts` a reader runs): the
 * script must give the same results on every local provider. Default path uses
 * memory only (offline/no image pulls). Set SBOX_SWAP_DOCKER=1 to also compare
 * against a local Docker daemon when available.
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
    // Default to memory so the test suite stays offline/no-image-pull.
    // Opt in to the docker comparison explicitly: SBOX_SWAP_DOCKER=1
    const provider = process.env.SBOX_SWAP_DOCKER === "1" ? "" : "memory";
    const { stdout } = await execFileAsync("pnpm", ["exec", "tsx", "swap.ts"], {
      cwd: dir,
      encoding: "utf-8",
      env: { ...process.env, SBOX_PROVIDER: provider },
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
