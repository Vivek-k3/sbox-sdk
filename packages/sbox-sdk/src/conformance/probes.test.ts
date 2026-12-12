import type { ChildProcess } from "node:child_process";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  countProcessesCommand,
  nodeServerScript,
  OFF_ORIGIN_PATH,
  OFF_ORIGIN_URL,
  PORT_MARKER,
  plainSleepArgv,
  pythonServerScript,
  termIgnoringArgv,
} from "./probes.js";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) {
    c.kill("SIGKILL");
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

async function untilUp(url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fetch(url);
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw error;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

async function expectServerBehaviour(
  cmd: string,
  args: (port: number) => string[]
): Promise<void> {
  const port = await freePort();
  children.push(spawn(cmd, args(port), { stdio: "ignore" }));
  const base = `http://127.0.0.1:${port}`;
  await untilUp(`${base}/`);

  const ok = await fetch(`${base}/echo?x=1`);
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe(`${PORT_MARKER}:run1 path=/echo?x=1`);

  const redirect = await fetch(`${base}${OFF_ORIGIN_PATH}`, {
    redirect: "manual",
  });
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe(OFF_ORIGIN_URL);
}

describe("conformance probe: in-sandbox preview server", () => {
  it("node script answers a marker body and an off-origin 302", async () => {
    await expectServerBehaviour(process.execPath, (port) => [
      "-e",
      nodeServerScript(port, "run1"),
    ]);
  });

  it.skipIf(!hasPython)(
    "python script answers a marker body and an off-origin 302",
    async () => {
      await expectServerBehaviour("python3", (port) => [
        "-c",
        pythonServerScript(port, "run1"),
      ]);
    }
  );

  it("redirect target can never resolve (reserved .invalid TLD)", () => {
    expect(new URL(OFF_ORIGIN_URL).hostname.endsWith(".invalid")).toBe(true);
  });
});

describe("conformance probe: kill argv and process counter", () => {
  it("builds the TERM-ignoring argv with the token as $0", () => {
    expect(termIgnoringArgv("tok-1")).toEqual([
      "sh",
      "-c",
      'trap "" TERM; sleep 600; :',
      "tok-1",
    ]);
    expect(plainSleepArgv("tok-2")).toEqual([
      "sh",
      "-c",
      "sleep 600; :",
      "tok-2",
    ]);
  });

  it("rejects tokens that are unsafe to splice into a shell", () => {
    expect(() => countProcessesCommand("a;b")).toThrow(/unsafe/);
    expect(() => countProcessesCommand("a b")).toThrow(/unsafe/);
    expect(() => countProcessesCommand("")).toThrow(/unsafe/);
  });

  const count = (token: string): number =>
    Number.parseInt(
      execFileSync("sh", ["-c", countProcessesCommand(token)], {
        encoding: "utf-8",
      }).trim(),
      10
    );

  it.skipIf(!existsSync("/proc/self/cmdline"))(
    "counts a TERM-ignoring process until SIGKILL ends it, never counting itself",
    async () => {
      const token = `sbox-kill-unit-${process.pid}-${Date.now()}`;
      expect(count(token)).toBe(0);

      const [cmd, ...args] = termIgnoringArgv(token);
      const child = spawn(cmd as string, args, { stdio: "ignore" });
      children.push(child);
      // Give the shell time to install its trap.
      await new Promise((r) => setTimeout(r, 300));
      expect(count(token)).toBe(1);

      child.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      expect(count(token)).toBe(1); // TERM is ignored

      child.kill("SIGKILL");
      const deadline = Date.now() + 5000;
      while (count(token) !== 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(count(token)).toBe(0);
    }
  );
});
