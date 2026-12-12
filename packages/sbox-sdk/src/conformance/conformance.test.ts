import { describe, expect, it } from "vitest";

import type { CapabilityMap } from "../internal/capabilities.js";
import { createSandboxClient } from "../internal/client.js";
import { AllProvidersFailedError } from "../internal/errors.js";
import type { DriverHandle, SandboxProvider } from "../internal/types.js";
import { memory } from "../memory/index.js";
import { failing } from "../testing/index.js";
import { runConformance } from "./index.js";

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
});

const PORTS_ROUND_TRIP =
  "ports: fetch round-trips through the preview (status + body marker)";
const PORTS_REDIRECT = "ports: fetch refuses a redirect off the preview origin";
const KILL_TERM =
  "exec: kill() ends a TERM-ignoring process (SIGKILL fallback)";
const KILL_IMMEDIATE = "exec: kill() right after spawn takes effect";
const NEW_CHECKS = [
  PORTS_ROUND_TRIP,
  PORTS_REDIRECT,
  KILL_TERM,
  KILL_IMMEDIATE,
];

/** Memory provider whose handles override the given driver members. */
function memoryWith(
  patch: (h: DriverHandle) => Partial<DriverHandle>,
  caps: Partial<CapabilityMap> = {}
): SandboxProvider {
  const base = memory();
  const wrap =
    (open: SandboxProvider["create"] | SandboxProvider["connect"]) =>
    async (...args: unknown[]) => {
      const h = await (open as (...a: unknown[]) => Promise<DriverHandle>)(
        ...args
      );
      return { ...h, ...patch(h) };
    };
  return {
    ...base,
    capabilities: { ...base.capabilities, ...caps },
    connect: wrap(base.connect.bind(base)) as SandboxProvider["connect"],
    create: wrap(base.create.bind(base)) as SandboxProvider["create"],
  };
}

describe("live-only ports.fetch and kill checks", () => {
  it("do not run at all in an offline (non-live) run", async () => {
    const report = await runConformance(memory());
    const names = report.checks.map((c) => c.name);
    for (const n of NEW_CHECKS) {
      expect(names).not.toContain(n);
    }
  });

  it("run live: kill checks pass and report timing, ports skip with a reason", async () => {
    const report = await runConformance(memory(), { live: true });
    const by = new Map(report.checks.map((c) => [c.name, c]));
    for (const n of [KILL_TERM, KILL_IMMEDIATE]) {
      const c = by.get(n);
      expect(c, n).toBeDefined();
      expect(c?.ok, `${n}: ${c?.error}`).toBe(true);
      expect(c?.skipped).toBeUndefined();
      expect(c?.note).toMatch(/settled after \d+ms|gone \d+ms after kill/);
    }
    // The memory provider has no python3 or node: a stated skip, not a pass.
    expect(by.get(PORTS_ROUND_TRIP)?.skipped).toMatch(/no python3 or node/);
    expect(by.get(PORTS_REDIRECT)?.skipped).toMatch(/round-trip check/);
    expect(report.passed).toBe(true);
  });

  it("skip the ports checks, with the reason, when exposePort is unsupported", async () => {
    const report = await runConformance(
      memoryWith(() => ({}), { exposePort: "unsupported" }),
      { live: true }
    );
    for (const n of [PORTS_ROUND_TRIP, PORTS_REDIRECT]) {
      const c = report.checks.find((x) => x.name === n);
      expect(c?.ok).toBe(true);
      expect(c?.skipped).toMatch(/exposePort: unsupported/);
    }
  });

  it("skip the kill checks, with the reason, without background + killProcess", async () => {
    const report = await runConformance(
      memoryWith(() => ({}), {
        background: "unsupported",
        killProcess: "unsupported",
      }),
      { live: true }
    );
    for (const n of [KILL_TERM, KILL_IMMEDIATE]) {
      const c = report.checks.find((x) => x.name === n);
      expect(c?.skipped).toMatch(/background \+ killProcess/);
    }
  });

  it("fail when kill() is a silent no-op (a dropped kill is caught)", async () => {
    const report = await runConformance(
      memoryWith(() => ({ killProcess: () => {} })),
      { killEscalationMs: 1500, live: true }
    );
    for (const n of [KILL_TERM, KILL_IMMEDIATE]) {
      const c = report.checks.find((x) => x.name === n);
      expect(c?.ok, n).toBe(false);
      expect(c?.error).toMatch(/not done \d+ms after kill \(budget 1500ms\)/);
    }
    expect(report.passed).toBe(false);
  }, 30_000);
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
