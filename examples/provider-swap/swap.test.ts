/**
 * Runs the example end to end (the same `tsx swap.ts` a reader runs): the
 * script must give the same results on every local provider. Default path uses
 * memory only (offline/no image pulls). Set SBOX_SWAP_DOCKER=1 to also compare
 * against a local Docker daemon when available.
 */
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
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

  describe("default path with no usable Docker daemon", () => {
    // No SBOX_PROVIDER: the example probes Docker, then falls back to memory.
    // It must exit on its own, well inside the 5 s probe bound plus startup.
    const runDefault = async (dockerHost: string) => {
      const { SBOX_PROVIDER: _unset, ...rest } = process.env;
      const env = { ...rest, DOCKER_HOST: dockerHost };
      const started = Date.now();
      const { stdout } = await execFileAsync(
        "pnpm",
        ["exec", "tsx", "swap.ts"],
        {
          cwd: dir,
          encoding: "utf-8",
          env,
          timeout: 15_000,
        }
      );
      return { elapsedMs: Date.now() - started, stdout };
    };

    it("falls back to memory and exits when DOCKER_HOST is unreachable", async () => {
      const { elapsedMs, stdout } = await runDefault("tcp://127.0.0.1:1");
      expect(stdout).toMatch(/^providers: memory$/mu);
      expect(stdout).toContain("one provider found");
      // The probe fails fast, so the 5 s probe timer must not linger.
      expect(elapsedMs).toBeLessThan(4000);
    }, 20_000);

    it("falls back to memory and exits when the daemon never answers", async () => {
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        // Accept and say nothing.
        sockets.add(socket);
        socket.on("error", () => socket.destroy());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const { port } = server.address() as AddressInfo;
        const { elapsedMs, stdout } = await runDefault(
          `tcp://127.0.0.1:${port}`
        );
        expect(stdout).toMatch(/^providers: memory$/mu);
        expect(stdout).toContain("one provider found");
        // 5 s probe bound plus process startup (about 1.5 s on a CI runner).
        // A hang runs into the 15 s kill instead.
        expect(elapsedMs).toBeLessThan(8000);
      } finally {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close();
        await once(server, "close");
      }
    }, 20_000);
  });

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
