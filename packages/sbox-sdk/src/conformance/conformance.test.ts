import { describe, expect, it } from "vitest";

import { createSandboxClient } from "../internal/client.js";
import { AllProvidersFailedError } from "../internal/errors.js";
import type { DriverHandle, SandboxProvider } from "../internal/types.js";
import { memory } from "../memory/index.js";
import { failing } from "../testing/index.js";
import { runConformance } from "./index.js";

/** memory(), with each sandbox handle passed through `wrap`. */
function wrapMemory(
  wrap: (h: DriverHandle<unknown>) => DriverHandle<unknown>
): SandboxProvider {
  const base = memory() as unknown as SandboxProvider;
  return {
    ...base,
    create: async (...args: Parameters<SandboxProvider["create"]>) =>
      wrap((await base.create(...args)) as DriverHandle<unknown>),
  } as SandboxProvider;
}

describe("memory provider conformance", () => {
  it("passes with native fs", async () => {
    const report = await runConformance(memory(), {
      expectedCaps: { codeInterpreter: "unsupported", snapshot: "native" },
      live: true,
      template: {
        source: {
          context: { "hello.txt": "from template" },
          dockerfile:
            "FROM debian:bookworm-slim\nCOPY hello.txt /app/hello.txt\n",
        },
      },
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(JSON.stringify(failed, null, 2)).toBe("[]");
    expect(report.passed).toBe(true);
  });

  it("passes with bare fs (exercises exec-based polyfills)", async () => {
    const report = await runConformance(memory({ bareFs: true }), {
      live: true,
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(JSON.stringify(failed, null, 2)).toBe("[]");
    expect(report.passed).toBe(true);
  });

  it("records skipped check names in report.skipped", async () => {
    const skip = ["exec: stdout and stderr are separate"];
    const report = await runConformance(memory(), { skip });
    expect(report.passed).toBe(true);
    expect(report.skipped).toEqual(skip);
    expect(report.checks.some((c) => c.name === skip[0])).toBe(false);
  });
});

describe("client behavior", () => {
  it("defaults to the in-memory provider with zero config", async () => {
    const client = createSandboxClient();
    expect(client.provider).toBe("memory");
    const sb = await client.create();
    const r = await sb.commands.run("echo zero-config");
    expect(r.stdout.trim()).toBe("zero-config");
  });

  it("await buffers and for-await streams the SAME run() handle", async () => {
    const client = createSandboxClient();
    const sb = await client.create();
    const buffered = await sb.commands.run("echo abc");
    expect(buffered.stdout.trim()).toBe("abc");

    let streamed = "";
    for await (const ev of sb.commands.run("echo def")) {
      if (ev.type === "stdout") {
        streamed += ev.data;
      }
    }
    expect(streamed.trim()).toBe("def");
  });

  it("retries a transient create failure then succeeds via fallback (with idempotencyKey)", async () => {
    const client = createSandboxClient({
      fallback: [memory()],
      provider: failing(),
      retry: { retries: 0 },
    });
    const sb = await client.create({ idempotencyKey: "k1" });
    expect(sb.provider).toBe("memory");
  });

  it("does NOT fall back without an idempotencyKey (avoids orphaned VMs)", async () => {
    const client = createSandboxClient({
      fallback: [memory()],
      provider: failing(),
      retry: { retries: 0 },
    });
    await expect(client.create()).rejects.toThrow();
  });

  it("aggregates fallback failures into AllProvidersFailedError", async () => {
    const client = createSandboxClient({
      fallback: [failing({ name: "b" })],
      provider: failing({ name: "a" }),
      retry: { retries: 0 },
    });
    await expect(
      client.create({ idempotencyKey: "k2" })
    ).rejects.toBeInstanceOf(AllProvidersFailedError);
  });
});

describe("conformance check budgets", () => {
  it("snapshots: create gets the template budget, not the per-check default", async () => {
    // A snapshot slower than checkTimeoutMs (Daytona can take > 5 min live).
    const provider = wrapMemory((h) => {
      const snapshot = h.snapshot!.bind(h);
      return Object.assign(h, {
        snapshot: async (...a: Parameters<typeof snapshot>) => {
          await new Promise((r) => setTimeout(r, 1500));
          return snapshot(...a);
        },
      });
    });
    const report = await runConformance(provider, { checkTimeoutMs: 1000 });
    const snap = report.checks.find(
      (c) => c.name === "snapshots: create returns a ref"
    );
    expect(snap).toMatchObject({ ok: true });
    expect(snap!.ms).toBeGreaterThanOrEqual(1400);
  }, 60_000);

  it("realTime kill check: sleeps 6 s and looks for the marker after 8 s", async () => {
    const cmds: string[] = [];
    const provider = wrapMemory((h) => {
      const exec = h.exec.bind(h);
      return Object.assign(h, {
        exec: (cmd: string, ...rest: unknown[]) => {
          cmds.push(cmd);
          return (exec as (...a: unknown[]) => ReturnType<typeof exec>)(
            cmd,
            ...rest
          );
        },
      });
    });
    const report = await runConformance(provider, { realTime: true });
    const kill = report.checks.find(
      (c) => c.name === "exec: kill() ends a running command"
    );
    expect(kill).toMatchObject({ ok: true });
    expect(kill!.ms).toBeGreaterThanOrEqual(7900);
    expect(cmds.some((c) => c.startsWith("sleep 6; echo late > "))).toBe(true);
  }, 60_000);
});
