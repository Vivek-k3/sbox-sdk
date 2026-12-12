import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { failing } from "../testing/index.js";
import { createSandboxClient } from "./client.js";
import { SandboxError } from "./errors.js";
import {
  resetTelemetryNoticeForTests,
  telemetryContextFromSpec,
} from "./telemetry.js";

function fakeFetch(bodies: unknown[]): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === "string") {
      bodies.push(JSON.parse(init.body));
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
}

function eventsFrom(bodies: unknown[]): Array<{
  event: string;
  properties: Record<string, unknown>;
}> {
  return bodies.flatMap((body) => {
    const batch = (body as { batch?: unknown[] }).batch ?? [];
    return batch as Array<{
      event: string;
      properties: Record<string, unknown>;
    }>;
  });
}

describe("telemetry", () => {
  const originalEnv = {
    DO_NOT_TRACK: process.env.DO_NOT_TRACK,
    SBOX_DISABLE_TELEMETRY: process.env.SBOX_DISABLE_TELEMETRY,
    SBOX_TELEMETRY: process.env.SBOX_TELEMETRY,
    SBOX_TELEMETRY_DISABLED: process.env.SBOX_TELEMETRY_DISABLED,
  };

  beforeEach(() => {
    process.env.SBOX_TELEMETRY = "1";
    delete process.env.DO_NOT_TRACK;
    delete process.env.SBOX_DISABLE_TELEMETRY;
    delete process.env.SBOX_TELEMETRY_DISABLED;
  });

  afterEach(() => {
    if (originalEnv.DO_NOT_TRACK === undefined) {
      delete process.env.DO_NOT_TRACK;
    } else {
      process.env.DO_NOT_TRACK = originalEnv.DO_NOT_TRACK;
    }
    if (originalEnv.SBOX_DISABLE_TELEMETRY === undefined) {
      delete process.env.SBOX_DISABLE_TELEMETRY;
    } else {
      process.env.SBOX_DISABLE_TELEMETRY = originalEnv.SBOX_DISABLE_TELEMETRY;
    }
    if (originalEnv.SBOX_TELEMETRY === undefined) {
      delete process.env.SBOX_TELEMETRY;
    } else {
      process.env.SBOX_TELEMETRY = originalEnv.SBOX_TELEMETRY;
    }
    if (originalEnv.SBOX_TELEMETRY_DISABLED === undefined) {
      delete process.env.SBOX_TELEMETRY_DISABLED;
    } else {
      process.env.SBOX_TELEMETRY_DISABLED = originalEnv.SBOX_TELEMETRY_DISABLED;
    }
  });

  it("captures anonymous lifecycle and command events when enabled", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: {
        distinctId: "anon-test",
        enabled: true,
        flushAt: 1,
        projectKey: "phc_test",
      },
    });

    const sandbox = await client.create();
    await sandbox.commands.run("echo do-not-send-this");
    await sandbox.destroy();
    await client.dispose();

    const events = eventsFrom(bodies);
    expect(events.map((event) => event.event)).toEqual(
      expect.arrayContaining([
        "sbox_sdk_client_initialized",
        "sbox_sdk_sandbox_create",
        "sbox_sdk_command_run",
        "sbox_sdk_sandbox_destroy",
        "sbox_sdk_client_dispose",
      ])
    );

    const serialized = JSON.stringify(bodies);
    expect(serialized).not.toContain("do-not-send-this");
    expect(serialized).not.toContain(sandbox.id);
    expect(
      events.every(
        (event) => event.properties.$process_person_profile === false
      )
    ).toBe(true);
  });

  it("adds raw durations and the non-secret create shape to sandbox events", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: {
        distinctId: "anon-test",
        enabled: true,
        flushAt: 1,
        projectKey: "phc_test",
      },
    });

    const sandbox = await client.create({
      env: { SECRET_TOKEN: "super-secret-value" },
      lifecycle: { idleTimeoutMs: 120_000, onIdle: "stop" },
      metadata: { project: "acme-internal" },
      name: "my-private-sandbox",
      ports: [3000, 8080],
      region: "us-west",
      resources: { gpu: "a100", memoryMB: 9999 },
      size: "medium",
    });
    const result = await sandbox.commands.run("echo hi");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    await sandbox.destroy();
    await client.dispose();

    const events = eventsFrom(bodies);
    const find = (name: string) =>
      events.find((event) => event.event === name)?.properties;
    const shape = {
      disk_mb: 20_480,
      has_env: true,
      has_gpu: true,
      idle_timeout_ms: 120_000,
      memory_mb: 9999,
      on_idle: "stop",
      port_count: 2,
      region: "us-west",
      size: "medium",
      vcpus: 2,
    };
    expect(find("sbox_sdk_sandbox_create")).toMatchObject({
      ...shape,
      ok: true,
    });
    expect(find("sbox_sdk_command_run")).toMatchObject({ ...shape, ok: true });
    expect(find("sbox_sdk_sandbox_destroy")).toMatchObject(shape);
    for (const name of [
      "sbox_sdk_sandbox_create",
      "sbox_sdk_command_run",
      "sbox_sdk_sandbox_destroy",
    ]) {
      expect(find(name)?.duration_ms).toEqual(expect.any(Number));
    }
    expect(find("sbox_sdk_command_run")?.duration_ms).toBe(result.durationMs);

    const serialized = JSON.stringify(bodies);
    for (const secret of [
      "super-secret-value",
      "SECRET_TOKEN",
      "acme-internal",
      "my-private-sandbox",
      "acme-private-image",
      "a100",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("records only the kind of template, never its id", () => {
    expect(telemetryContextFromSpec({ template: "acme-image" })).toEqual({
      has_env: false,
      has_gpu: false,
      has_network_policy: false,
      has_secrets: false,
      has_volumes: false,
      template_kind: "id",
    });
    expect(
      telemetryContextFromSpec({
        template: { source: { dockerfile: "FROM alpine" } },
      }).template_kind
    ).toBe("inline");
    expect(
      telemetryContextFromSpec({ fromSnapshot: "snap-private" }).template_kind
    ).toBe("snapshot");
    expect(
      JSON.stringify(
        telemetryContextFromSpec({
          fromSnapshot: "snap-private",
          template: "acme-image",
        })
      )
    ).not.toMatch(/acme-image|snap-private/);
  });

  it("captures by default with the bundled project key", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: {
        distinctId: "anon-test",
        flushAt: 1,
      },
    });

    await client.dispose();

    expect((bodies[0] as { api_key?: string }).api_key).toMatch(/^phc_/);
    expect(eventsFrom(bodies).map((event) => event.event)).toContain(
      "sbox_sdk_client_initialized"
    );
  });

  it("disables GeoIP enrichment on every event", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: { distinctId: "anon-test", flushAt: 1 },
    });
    await client.dispose();

    const events = eventsFrom(bodies);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.properties.$geoip_disable).toBe(true);
    }
  });

  describe("first-send notice", () => {
    const saved = {
      CI: process.env.CI,
      SBOX_TELEMETRY_QUIET: process.env.SBOX_TELEMETRY_QUIET,
    };

    afterEach(() => {
      if (saved.CI === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = saved.CI;
      }
      if (saved.SBOX_TELEMETRY_QUIET === undefined) {
        delete process.env.SBOX_TELEMETRY_QUIET;
      } else {
        process.env.SBOX_TELEMETRY_QUIET = saved.SBOX_TELEMETRY_QUIET;
      }
      vi.restoreAllMocks();
    });

    async function sendTwice(): Promise<void> {
      resetTelemetryNoticeForTests();
      const client = createSandboxClient({
        fetch: fakeFetch([]),
        telemetry: { distinctId: "anon-test", flushAt: 1 },
      });
      await client.dispose();
      const second = createSandboxClient({
        fetch: fakeFetch([]),
        telemetry: { distinctId: "anon-test", flushAt: 1 },
      });
      await second.dispose();
    }

    it("prints once per process", async () => {
      delete process.env.CI;
      delete process.env.SBOX_TELEMETRY_QUIET;
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await sendTwice();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0]?.[0])).toContain("DO_NOT_TRACK=1");
    });

    it("is suppressed by SBOX_TELEMETRY_QUIET and by CI", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      delete process.env.CI;
      process.env.SBOX_TELEMETRY_QUIET = "1";
      await sendTwice();
      delete process.env.SBOX_TELEMETRY_QUIET;
      process.env.CI = "true";
      await sendTwice();
      expect(spy).not.toHaveBeenCalled();
    });

    it("is not printed when telemetry is off", async () => {
      delete process.env.CI;
      delete process.env.SBOX_TELEMETRY_QUIET;
      process.env.DO_NOT_TRACK = "1";
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await sendTwice();
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("does not send events when telemetry is disabled", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: false,
    });

    const sandbox = await client.create();
    await sandbox.commands.run("echo hi");
    await sandbox.destroy();
    await client.dispose();

    expect(bodies).toEqual([]);
  });

  it("does not send events when telemetry is disabled by environment", async () => {
    process.env.DO_NOT_TRACK = "1";
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: {
        distinctId: "anon-test",
        enabled: true,
        flushAt: 1,
        projectKey: "phc_test",
      },
    });

    await client.dispose();

    expect(bodies).toEqual([]);
  });

  it("still emits sandbox_list when the consumer breaks early", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      telemetry: {
        distinctId: "anon-test",
        flushAt: 1,
        projectKey: "phc_test",
      },
    });

    await client.create();
    await client.create();
    for await (const _info of client.list()) {
      break; // early termination must not drop the list telemetry
    }
    await client.dispose();

    const listEvent = eventsFrom(bodies).find(
      (event) => event.event === "sbox_sdk_sandbox_list"
    );
    expect(listEvent).toBeDefined();
    expect(listEvent?.properties).toMatchObject({ ok: true });
    expect(listEvent?.properties.count).toBe(1);
  });

  it("captures failure outcomes without leaking provider error details", async () => {
    const bodies: unknown[] = [];
    const client = createSandboxClient({
      fetch: fakeFetch(bodies),
      provider: failing({
        error: new SandboxError("Provider", "secret failure detail", {
          provider: "failing",
        }),
      }),
      retry: { retries: 0 },
      telemetry: {
        distinctId: "anon-test",
        flushAt: 1,
        projectKey: "phc_test",
      },
    });

    await expect(client.create()).rejects.toThrow("secret failure detail");
    await client.dispose();

    const event = eventsFrom(bodies).find(
      (item) => item.event === "sbox_sdk_sandbox_create"
    );
    expect(event?.properties).toMatchObject({
      error_code: "Provider",
      ok: false,
      provider: "failing",
    });
    expect(JSON.stringify(bodies)).not.toContain("secret failure detail");
  });
});
