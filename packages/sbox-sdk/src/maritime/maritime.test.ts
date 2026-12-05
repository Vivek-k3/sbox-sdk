import type {
  Command,
  CodeExecution,
  FileWatchEvent,
  NetworkPolicy,
  CreateEphemeralSandboxParams,
  FileEntry,
  SandboxData,
  SandboxTemplate,
  SandboxUsageNow,
  SavedSnapshot,
} from "maritime-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CallContext,
  DriverHandle,
  DriverExec,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { DEFAULT_SIZES } from "../internal/capabilities.js";
import { memory } from "../memory/index.js";
import {
  maritime,
  MARITIME_CAPS,
  mapMaritimeError,
  mapMaritimeState,
  toMaritimeSpec,
  toMaritimeTemplate,
} from "./index.js";

type Mod = typeof import("maritime-sdk");
const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// The typed mock changes only the SDK's transport. Its exported classes, request
// serializers and response decoders run unchanged against MiniShell-backed VMs.
vi.mock("maritime-sdk", async (importOriginal) => {
  const actual = await importOriginal<Mod>();
  return {
    ...actual,
    Maritime: class extends actual.Maritime {
      constructor(options: ConstructorParameters<Mod["Maritime"]>[0]) {
        super({
          ...options,
          apiKey: options?.apiKey ?? "mk_offline",
          fetch: offlineFetch,
          maxRetries: 0,
        });
      }
    },
  } satisfies Mod;
});

interface RecordVm {
  data: SandboxData;
  expiresAt: string | null;
  mem: DriverHandle;
  commands: Map<string, { data: Command; process: DriverExec }>;
}
const state = {
  backend: memory(),
  vms: new Map<string, RecordVm>(),
  templates: new Map<string, SandboxTemplate>(),
  snapshots: new Map<string, SavedSnapshot>(),
  calls: [] as {
    path: string;
    method: string;
    body: unknown;
    headers: Headers;
  }[],
  seq: 0,
  commandSeq: 0,
  startupDelay: 0,
  failKill: false,
  nullKilledExit: false,
  failGet: false,
};
function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}
function failure(code: string, status = 404): Response {
  return json({ code, message: code }, status);
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected object");
  return Object.fromEntries(Object.entries(value));
}
function strings(value: unknown): Record<string, string> {
  const o = value === undefined ? {} : object(value);
  return Object.fromEntries(
    Object.entries(o).map(([k, v]) => {
      if (typeof v !== "string") throw new Error("expected string");
      return [k, v];
    })
  );
}
function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected string");
  return value;
}
function num(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number") throw new Error("expected number");
  return value;
}

function network(value: unknown): NetworkPolicy {
  const policy = object(value);
  if (policy.egress === "all" || policy.egress === "none")
    return { egress: policy.egress };
  if (
    policy.egress === "allowlist" &&
    Array.isArray(policy.hosts) &&
    policy.hosts.every((host): host is string => typeof host === "string")
  )
    return { egress: "allowlist", hosts: policy.hosts };
  throw new Error("invalid native network policy");
}

const offlineFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  const method = init?.method ?? "GET";
  const body: unknown =
    typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  const headers = new Headers(init?.headers);
  state.calls.push({ path: url.pathname, method, body, headers });
  if (!headers.has("Authorization") && !headers.has("X-Maritime-Token"))
    return failure("unauthenticated", 401);
  const b = body === undefined ? {} : object(body);
  const pathname = url.pathname;
  if (pathname === "/api/sandboxes/ephemeral") {
    if (method === "POST") {
      const existing = [...state.vms.values()].find(
        (v) => b.name && v.data.name === b.name && v.data.state !== "ended"
      );
      if (existing)
        return json({
          ...existing.data,
          expiresAt: null,
          endsWhenIdleSeconds: 300,
        });
      const id = `sbx-${++state.seq}`;
      const mem = await state.backend.create(
        { env: strings(b.env), metadata: strings(b.metadata) },
        ctx
      );
      const data: SandboxData = {
        id,
        name: typeof b.name === "string" ? b.name : null,
        state: "running",
        size: "small",
        resources: {
          vcpu: num(b.vcpu, 2),
          memoryMib: num(b.memoryMib, 4096),
          diskGib: num(b.diskGib, 12),
        },
        from: typeof b.from === "string" ? b.from : "base",
        screen: "none",
        network: { egress: "all" },
        endUser: null,
        forEndUser: false,
        timer: "idle",
        lifecycle: null,
        idleTimeoutSeconds: 300,
        keepAwake: false,
        deadline: null,
        dataPlaneUrl: `https://api-${id}.sb.mtm.sh/v1`,
        secret: "msk_fake",
        urlToken: "preview",
        publicPorts: [],
        metadata: strings(b.metadata),
        createdAt: new Date().toISOString(),
        endedAt: null,
        endedReason: null,
        pausedReason: null,
      };
      const expiresAt = new Date(
        Date.now() + num(b.timeLimitMinutes, 1440) * 60_000
      ).toISOString();
      state.vms.set(id, { data, expiresAt, mem, commands: new Map() });
      return json({ ...data, expiresAt, endsWhenIdleSeconds: 300 }, 201);
    }
    // One entry per page exercises the adapter's cursor traversal.
    const offset = Number(url.searchParams.get("cursor") ?? "0");
    const live = [...state.vms.values()].filter(
      (v) => v.data.state !== "ended"
    );
    return json({
      sandboxes: live.slice(offset, offset + 1).map((v) => ({
        ...v.data,
        expiresAt: v.expiresAt,
        endsWhenIdleSeconds: 300,
      })),
      nextCursor: offset + 1 < live.length ? String(offset + 1) : null,
    });
  }
  if (pathname.startsWith("/api/sandboxes/ephemeral/")) {
    const vm = state.vms.get(pathname.split("/").at(-1) ?? "");
    if (!vm) return failure("sandbox_not_found");
    if (method === "DELETE") {
      vm.data.state = "ended";
      vm.expiresAt = null;
      await vm.mem.destroy(ctx);
    } else if (method === "POST") {
      if (b.timeLimitMinutes !== undefined && b.lifetimeMinutes !== undefined)
        return failure("invalid_request", 400);
      // The native API accepts omission, defaulting to 1440 minutes.
      const minutes = b.timeLimitMinutes ?? b.lifetimeMinutes ?? 1440;
      if (
        typeof minutes !== "number" ||
        !Number.isInteger(minutes) ||
        minutes < 5 ||
        minutes > 1440
      )
        return failure("invalid_request", 400);
      vm.expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
    } else return failure("invalid_request", 405);
    return json({
      ...vm.data,
      expiresAt: vm.expiresAt,
      endsWhenIdleSeconds: 300,
    });
  }
  if (pathname === "/v1/templates") {
    if (method === "POST") {
      const name = string(b.name);
      const template: SandboxTemplate = {
        id: `tpl-${name}`,
        name,
        kind: "custom",
        status: "ready",
        image: null,
        dockerfile: string(b.dockerfile),
        startCmd: null,
        readyCmd: null,
        size: "small",
        resources: null,
        version: `sha256:${"0".repeat(64)}`,
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        readyAt: new Date().toISOString(),
      };
      state.templates.set(name, template);
      return json(template, 201);
    }
    return json({ data: [...state.templates.values()], nextCursor: null });
  }
  if (pathname.startsWith("/v1/templates/")) {
    const name = decodeURIComponent(pathname.split("/").at(-1) ?? "");
    const template = state.templates.get(name);
    if (!template) return failure("snapshot_not_found");
    if (method === "DELETE") {
      state.templates.delete(name);
      return json({ deleted: true });
    }
    return json(template);
  }
  if (pathname === "/v1/snapshots")
    return json({ data: [...state.snapshots.values()], nextCursor: null });
  if (pathname.startsWith("/v1/snapshots/")) {
    state.snapshots.delete(
      decodeURIComponent(pathname.split("/").at(-1) ?? "")
    );
    return json({ deleted: true });
  }
  if (pathname.startsWith("/v1/sandboxes/")) {
    const segments = pathname.split("/");
    const id = segments[3] ?? "";
    const vm =
      state.vms.get(id) ??
      [...state.vms.values()].find((v) => v.data.name === id);
    if (!vm) return failure("sandbox_not_found");
    switch (segments[4]) {
      case undefined:
        if (method === "PATCH" && b.network)
          vm.data.network = network(b.network);
        return json(vm.data);
      case "info":
        return json({
          ...vm.data,
          costSoFarUsd: null,
          runningSeconds: 1,
          storedBytes: 0,
          restoredFrom: null,
          recoveredFrom: null,
        });
      case "pause":
        vm.data.state = "paused";
        return json(vm.data);
      case "usage":
        return json({
          sandboxId: vm.data.id,
          state: vm.data.state,
          cpuPercent: 10,
          memoryUsedMib: 32,
          memoryMib: 4096,
          diskUsedGib: 1,
          diskGib: 12,
          idleSeconds: 0,
          runningCommands: 0,
        } satisfies SandboxUsageNow);
      case "urls":
        return json({
          url: `https://${num(b.port, 8080)}-${id}.sb.mtm.sh/${b.token ? "?token=preview" : ""}`,
        });
      case "save": {
        const name = string(b.name);
        const s: SavedSnapshot = {
          name,
          sourceSandboxId: id,
          size: "small",
          resources: vm.data.resources,
          screen: "none",
          storedBytes: 100,
          createdAt: new Date().toISOString(),
        };
        state.snapshots.set(name, s);
        return json(s);
      }
      case "commands":
        return json({
          data: [...vm.commands.values()].map((c) => c.data),
          nextCursor: null,
        });
    }
  }
  const vm = [...state.vms.values()].find(
    (v) => new URL(v.data.dataPlaneUrl).host === url.host
  );
  if (!vm) throw new Error(`Unhandled ${method} ${url}`);
  if (pathname === "/v1/code")
    return json({
      logs: { stdout: ["printed"], stderr: [] },
      results: [],
      error: null,
      executionCount: 1,
    } satisfies CodeExecution);
  if (pathname === "/v1/files/watch") {
    const events: FileWatchEvent[] = [
      {
        type: "create",
        path: "/tmp/a",
        newPath: null,
        at: new Date().toISOString(),
      },
      {
        type: "write",
        path: "/tmp/a",
        newPath: null,
        at: new Date().toISOString(),
      },
      {
        type: "rename",
        path: "/tmp/a",
        newPath: "/tmp/b",
        at: new Date().toISOString(),
      },
      {
        type: "remove",
        path: "/tmp/b",
        newPath: null,
        at: new Date().toISOString(),
      },
    ];
    return new Response(
      [
        ...events.map((e) => `event: change\ndata: ${JSON.stringify(e)}\n\n`),
        'event: closed\ndata: {"reason":"stopped"}\n\n',
      ].join(""),
      { headers: { "Content-Type": "text/event-stream" } }
    );
  }
  if (pathname === "/v1/commands" && method === "POST") {
    vm.data.state = "running";
    if (b.background !== true) {
      // resume() uses a foreground no-op and the SDK expects SSE.
      return new Response(
        `event: result\ndata: ${JSON.stringify({ id: "resume", sandboxId: vm.data.id, cmd: "true", cwd: "/tmp", background: false, state: "exited", exitCode: 0, signal: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), stdout: "", stderr: "", truncated: false })}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } }
      );
    }
    const id = `cmd-${++state.commandSeq}`;
    const data: Command = {
      id,
      sandboxId: vm.data.id,
      cmd: string(b.cmd),
      cwd: typeof b.cwd === "string" ? b.cwd : "/tmp",
      background: true,
      state: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      stdout: "",
      stderr: "",
      truncated: false,
    };
    const process = vm.mem.exec(
      string(b.cmd),
      {
        cwd: data.cwd,
        env: strings(b.env),
        ...(typeof b.stdin === "string" ? { stdin: b.stdin } : {}),
      },
      ctx
    );
    vm.commands.set(id, { data, process });
    void (async () => {
      for await (const e of process) {
        if (e.type === "stdout") data.stdout += e.data;
        if (e.type === "stderr") data.stderr += e.data;
        if (e.type === "exit") {
          data.exitCode =
            data.signal && state.nullKilledExit ? null : e.exitCode;
          data.state = data.signal ? "killed" : "exited";
          data.endedAt = new Date().toISOString();
        }
      }
    })();
    if (state.startupDelay) await pause(state.startupDelay);
    return json(data, 201);
  }
  if (vm.data.state === "ended") return failure("sandbox_ended", 409);
  if (pathname.startsWith("/v1/commands/")) {
    const c = vm.commands.get(pathname.split("/")[3] ?? "");
    if (!c) return failure("resource_not_found");
    if (method === "POST") {
      if (state.failKill) return failure("internal_error", 500);
      c.data.signal = "SIGKILL";
      await c.process.kill();
      for (let i = 0; c.data.state === "running" && i < 50; i++) await pause(1);
    } else if (state.failGet) return failure("internal_error", 500);
    return json(c.data);
  }
  if (pathname === "/v1/files") {
    const path = url.searchParams.get("path") ?? "/tmp";
    if (method === "PUT") {
      if (!(init?.body instanceof Uint8Array))
        throw new Error("native file writes must send bytes");
      await vm.mem.writeFile(path, init.body, ctx);
      return new Response(null, { status: 204 });
    }
    if (method === "DELETE") {
      await vm.mem.remove?.(
        path,
        url.searchParams.get("recursive") === "true",
        ctx
      );
      return new Response(null, { status: 204 });
    }
    try {
      return new Response(new Uint8Array(await vm.mem.readFile(path, ctx)));
    } catch {
      return failure("file_not_found");
    }
  }
  if (pathname === "/v1/files/list") {
    const path = url.searchParams.get("path") ?? "/tmp";
    const entries = (await vm.mem.listDir?.(path, ctx)) ?? [];
    const files: FileEntry[] = await Promise.all(
      entries.map(async (e) => ({
        path: e.path,
        type: e.type,
        sizeBytes: (await vm.mem.stat?.(e.path, ctx))?.size ?? 0,
        modifiedAt: new Date().toISOString(),
      }))
    );
    return json({ data: files });
  }
  throw new Error(`Unhandled ${method} ${url}`);
};

beforeEach(() => {
  state.backend = memory();
  state.vms.clear();
  state.templates.clear();
  state.snapshots.clear();
  state.calls = [];
  state.seq = 0;
  state.commandSeq = 0;
  state.startupDelay = 0;
  state.failKill = false;
  state.nullKilledExit = false;
  state.failGet = false;
});

describe("Maritime", () => {
  it("runs full offline live conformance through published SDK serializers and MiniShell", async () => {
    const report = await runConformance(maritime({}), {
      live: true,
      template: { source: { image: "python:3.12" } },
    });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.passed).toBe(true);
    console.info(`Maritime conformance: ${report.checks.length} checks passed`);
  }, 30_000);

  it("maps the complete rich create spec and native idempotency key", () => {
    const spec = toMaritimeSpec(
      {
        template: "python",
        name: "job",
        env: { A: "b" },
        metadata: { x: "y" },
        resources: { vcpus: 4, memoryMB: 8192, diskMB: 20 * 1024 },
        lifecycle: {
          idleTimeoutMs: 120_000,
          onIdle: "pause",
          autoResume: true,
        },
        network: { mode: "allow-list", domains: ["*.github.com"] },
        previewVisibility: "private",
        idempotencyKey: "ignored",
      },
      { idempotencyKey: "ctx-key" }
    );
    expect(spec).toEqual({
      from: "python",
      name: "job",
      env: { A: "b" },
      metadata: { x: "y" },
      vcpu: 4,
      memoryMib: 8192,
      diskGib: 20,
      idleMinutes: 2,
      onIdle: "pause",
      network: { egress: "allowlist", hosts: ["*.github.com"] },
      idempotencyKey: "ctx-key",
    } satisfies CreateEphemeralSandboxParams);
    expect(
      toMaritimeSpec(
        { fromSnapshot: "saved", lifecycle: { onIdle: "destroy" } },
        {}
      )
    ).toEqual({ from: "saved", onIdle: "kill" });
  });
  it.each([
    { region: "de" },
    { volumes: [{ id: "x", mountPath: "/data" }] },
    { secrets: [{ name: "x" }] },
    { ports: [80] },
    { resources: { shmMB: 1024 } },
    { resources: { gpuCount: 0 } },
    { resources: { memoryMB: 1025 } },
    { resources: { vcpus: 17 } },
    { resources: { diskMB: 5000 } },
    { lifecycle: { autoResume: false } },
    { lifecycle: { onIdle: "stop" as const } },
    { lifecycle: { idleTimeoutMs: 10 } },
    { lifecycle: { maxAgeMs: 300_000 } },
    { ttlMs: 300_000 },
    { network: { mode: "allow-all" as const, cidrs: ["0.0.0.0/0"] } },
    { network: { mode: "allow-all" as const, deny: { domains: ["x"] } } },
    { templateRef: { id: "x", provider: "e2b", raw: null } },
    { template: "x", fromSnapshot: "y" },
  ])("rejects unsupported spec %j before creating", async (spec) => {
    await expect(
      createSandboxClient({ provider: maritime({}), telemetry: false }).create(
        spec
      )
    ).rejects.toMatchObject({ code: "Validation" });
    expect(state.calls).toEqual([]);
  });
  it.each([401, 403, 404, 409, 429, 402, 400, 422])(
    "maps HTTP %i",
    (status) => {
      const expected = {
        401: "Unauthorized",
        403: "Unauthorized",
        404: "NotFound",
        409: "Conflict",
        429: "QuotaExceeded",
        402: "QuotaExceeded",
        400: "Validation",
        422: "Validation",
      };
      expect(
        mapMaritimeError(Object.assign(new Error("refused"), { status }))?.code
      ).toBe(expected[status as keyof typeof expected]);
    }
  );
  it("maps command timeout and quota errors", () => {
    expect(
      mapMaritimeError(
        Object.assign(new Error("late"), { code: "command_timeout" })
      )?.code
    ).toBe("Timeout");
    expect(
      mapMaritimeError(
        Object.assign(new Error("full"), { code: "out_of_capacity" })
      )
    ).toMatchObject({ code: "QuotaExceeded", retryable: true });
  });
  it.each([
    ["starting", "creating"],
    ["running", "running"],
    ["pausing", "suspending"],
    ["paused", "paused"],
    ["resuming", "creating"],
    ["ended", "destroyed"],
    ["error", "error"],
  ] as const)("maps state %s", (state, expected) =>
    expect(mapMaritimeState(state)).toBe(expected)
  );
  it("paginates and filters before limit, and getInfo reads current state", async () => {
    const p = maritime({});
    await p.create({ metadata: { team: "a" } }, ctx);
    const b = await p.create(
      { name: "b", metadata: { team: "b", second: "match" } },
      ctx
    );
    const c = await p.create({ metadata: { team: "b", second: "match" } }, ctx);
    await c.pause?.(ctx);
    const out = [];
    for await (const i of p.list?.(
      { metadata: { team: "b", second: "match" }, state: "paused", limit: 1 },
      ctx
    ) ?? [])
      out.push(i);
    expect(out.map((x) => x.id)).toEqual([c.id]);
    expect((await c.getInfo(ctx)).state).toBe("paused");
    expect((await b.getInfo(ctx)).state).toBe("running");
    const calls = state.calls.length;
    for await (const _ of p.list?.({ limit: 0 }, ctx) ?? [])
      throw new Error("unexpected");
    expect(state.calls.length).toBe(calls);
  });
  it("declares a create contract that matches toMaritimeSpec", () => {
    const flags = maritime({}).flags;
    expect(flags?.idempotency).toBe("exact");
    // Custom resources are accepted, so there are no fixed tiers to declare.
    expect(flags?.sizes).toEqual(DEFAULT_SIZES);
    const rejected = {
      gpu: { resources: { gpu: "a100" } },
      maxAgeMs: { lifecycle: { maxAgeMs: 3_600_000 } },
      shmMB: { resources: { shmMB: 64 } },
    } as const;
    for (const [field, spec] of Object.entries(rejected)) {
      expect(flags?.specSupport?.[field as keyof typeof rejected]).toBe(
        "rejected"
      );
      expect(() => toMaritimeSpec(spec, {})).toThrowError(
        expect.objectContaining({ code: "Validation" })
      );
    }
    for (const field of [
      "vcpus",
      "memoryMB",
      "diskMB",
      "idleTimeoutMs",
    ] as const)
      expect(flags?.specSupport?.[field]).toBe("exact");
    // Exact fields are never rounded: off-grid values throw instead.
    expect(() =>
      toMaritimeSpec({ lifecycle: { idleTimeoutMs: 90_000 } }, {})
    ).toThrowError(expect.objectContaining({ code: "Validation" }));
    expect(() =>
      toMaritimeSpec({ resources: { memoryMB: 1500 } }, {})
    ).toThrowError(expect.objectContaining({ code: "Validation" }));
  });
  it("verify only authenticates a list; create uses the caller's key header", async () => {
    const p = maritime({});
    await p.verify?.(ctx);
    expect(state.calls.map((c) => c.method)).toEqual(["GET"]);
    await p.create({}, { ...ctx, idempotencyKey: "stable" });
    expect(state.calls.at(-1)?.headers.get("Idempotency-Key")).toBe("stable");
  });
  it("does not create a command for an already aborted signal or reject an unread pid unhandled", async () => {
    const h = await maritime({}).create({}, ctx);
    const ac = new AbortController();
    ac.abort();
    const e = h.exec("sleep 30", { signal: ac.signal }, ctx);
    await expect(async () => {
      for await (const _ of e) {
        /* consume */
      }
    }).rejects.toMatchObject({ aborted: true });
    expect(state.commandSeq).toBe(0);
    await pause(10);
  });
  it("kills a process whose native startup completes after abort", async () => {
    const h = await maritime({}).create({}, ctx);
    state.startupDelay = 50;
    const ac = new AbortController();
    const e = h.exec("sleep 30", { signal: ac.signal }, ctx);
    await pause(10);
    ac.abort();
    await expect(async () => {
      for await (const _ of e) {
        /* consume */
      }
    }).rejects.toMatchObject({ aborted: true });
    await pause(100);
    expect([...state.vms.values()][0]?.commands.get("cmd-1")?.data.state).toBe(
      "killed"
    );
  });
  it("maps a signal-killed command with a null exit code to 128+signal", async () => {
    const h = await maritime({}).create({}, ctx);
    state.nullKilledExit = true;
    const e = h.exec("sleep 30", {}, ctx);
    await e.pid;
    await e.kill("SIGKILL");
    const events: unknown[] = [];
    for await (const ev of e) events.push(ev);
    expect(events.at(-1)).toMatchObject({
      type: "exit",
      exitCode: 137,
      signal: "SIGKILL",
    });
  });
  it("kills a running process on abort and removes the signal listener", async () => {
    const h = await maritime({}).create({}, ctx);
    const ac = new AbortController();
    const remove = vi.spyOn(ac.signal, "removeEventListener");
    const e = h.exec("sleep 30", { signal: ac.signal }, ctx);
    await e.pid;
    ac.abort();
    await expect(async () => {
      for await (const _ of e) {
        /* consume */
      }
    }).rejects.toMatchObject({ aborted: true });
    await pause(30);
    expect(remove).toHaveBeenCalled();
    expect([...state.vms.values()][0]?.commands.get("cmd-1")?.data.state).toBe(
      "killed"
    );
  });
  it("reports failed cancellation cleanup on destroy", async () => {
    const h = await maritime({}).create({}, ctx);
    state.startupDelay = 20;
    state.failKill = true;
    const ac = new AbortController();
    const e = h.exec("sleep 0.1", { signal: ac.signal }, ctx);
    ac.abort();
    await expect(async () => {
      for await (const _ of e) {
        /* consume */
      }
    }).rejects.toBeDefined();
    await pause(80);
    await expect(h.destroy(ctx)).rejects.toBeDefined();
  });
  it("marks private previews with a token usable by browser WebSockets", async () => {
    const h = await maritime({}).create({ previewVisibility: "private" }, ctx);
    const preview = await h.exposePort?.(8080, {}, ctx);
    expect(preview?.auth).toEqual({
      type: "query",
      param: "token",
      token: "preview",
    });
    expect(MARITIME_CAPS.pty).toBe("unsupported");
  });
  it("retains full template provenance, gives exact lookup priority and emits one final ready", async () => {
    const p = maritime({});
    const client = createSandboxClient({ provider: p, telemetry: false });
    const events: string[] = [];
    const ref = await client.templates!.build(
      { source: { image: "python:3.12" }, name: "example" },
      {
        onEvent: (e) => {
          if (e.type === "status") events.push(e.status);
        },
      }
    );
    expect(ref.cacheKey).toMatch(/^[a-f0-9]{64}$/);
    expect(events.filter((e) => e === "ready")).toHaveLength(1);
    expect((await client.templates!.get(ref.cacheKey!))?.id).toBe("example");
    expect((await client.templates!.get("tpl-example"))?.id).toBe("example");
    const t = state.templates.get("example");
    if (!t) throw new Error("fixture");
    state.templates.set(ref.cacheKey!, {
      ...t,
      name: ref.cacheKey!,
      dockerfile: null,
      kind: "stock",
      id: null,
    });
    expect((await client.templates!.get(ref.cacheKey!))?.id).toBe(ref.cacheKey);
    expect(
      toMaritimeTemplate({
        name: "a",
        cacheKey: "a".repeat(64),
        source: { dockerfile: "FROM alpine" },
      }).dockerfile
    ).toContain("# sbox-sdk-cache-key:");
  });
  it("maps native file-watch events, Python contexts and snapshot semantics", async () => {
    const p = maritime({});
    const h = await p.create({ template: "code-interpreter" }, ctx);
    const seen: string[] = [];
    const close = await h.watch?.(
      "/tmp",
      (event) => seen.push(`${event.type}:${event.path}`),
      true,
      ctx
    );
    await pause(10);
    await close?.();
    expect(seen).toEqual([
      "create:/tmp/a",
      "modify:/tmp/a",
      "delete:/tmp/a",
      "create:/tmp/b",
      "delete:/tmp/b",
    ]);
    expect(await h.createContext?.({ language: "python" }, ctx)).toMatchObject({
      language: "python",
    });
    const context = { id: "one", language: "python" };
    expect(await h.runCode?.("print(1)", { context }, ctx)).toEqual({
      logs: { stdout: ["printed"], stderr: [] },
      results: [],
    });
    expect(state.calls.at(-1)?.body).toMatchObject({
      language: "python",
      context: "one",
    });
    await expect(
      h.runCode?.("x", { language: "javascript" }, ctx)
    ).rejects.toMatchObject({ code: "Validation" });
    expect(
      await h.snapshot?.({ name: "save", mode: "memory" }, ctx)
    ).toMatchObject({ includesMemory: true, id: "save" });
    await expect(
      h.snapshot?.({ mode: "filesystem" }, ctx)
    ).rejects.toMatchObject({ code: "Validation" });
    expect(await h.listSnapshots?.(ctx)).toHaveLength(1);
    await h.deleteSnapshot?.("save", ctx);
    expect(await h.listSnapshots?.(ctx)).toEqual([]);
    await h.destroy(ctx);
  });
  it("enforces local timeouts and passes rounded native seconds", async () => {
    const h = await maritime({}).create({}, ctx);
    const e = h.exec("sleep 30", { timeoutMs: 30 }, ctx);
    await expect(async () => {
      for await (const _ of e) {
        /* consume */
      }
    }).rejects.toMatchObject({ code: "Timeout" });
    expect(
      state.calls.find((c) => c.path === "/v1/commands" && c.method === "POST")
        ?.body
    ).toMatchObject({ timeoutSeconds: 1, background: true });
    await h.destroy(ctx);
  });
  it("kills a late process after kill() while startup is pending", async () => {
    const h = await maritime({}).create({}, ctx);
    state.startupDelay = 30;
    const e = h.exec("sleep 30", {}, ctx);
    await e.kill();
    expect([...state.vms.values()][0]?.commands.get("cmd-1")?.data.state).toBe(
      "killed"
    );
    await h.destroy(ctx);
  });
  it("rejects unsupported template settings without a remote build", () => {
    const base = { name: "a", cacheKey: "a".repeat(64) };
    for (const source of [
      { snapshot: "disk" },
      { image: "private", registryAuth: { username: "u", password: "p" } },
      { dockerfile: "FROM alpine", context: {} },
    ]) {
      expect(() => toMaritimeTemplate({ ...base, source })).toThrow();
    }
    expect(state.calls).toEqual([]);
  });
  it("destroys a VM with a running command without reporting redundant kill failures", async () => {
    const h = await maritime({}).create({}, ctx);
    const execution = h.exec("sleep 30", {}, ctx);
    await execution.pid;
    await expect(h.destroy(ctx)).resolves.toBeUndefined();
    expect((await h.getInfo(ctx)).state).toBe("destroyed");
  });
  it("uses the provider running-time option without weakening maxAgeMs", async () => {
    const h = await maritime({ timeLimitMinutes: 30 }).create({}, ctx);
    expect(state.calls[0]?.body).toMatchObject({ timeLimitMinutes: 30 });
    await h.setTimeout?.(600_000, ctx);
    expect(state.calls.at(-1)?.body).toMatchObject({ timeLimitMinutes: 10 });
    await expect(
      maritime({ timeLimitMinutes: 4 }).create({}, ctx)
    ).rejects.toMatchObject({ code: "Validation" });
    await h.destroy(ctx);
  });
  it("keeps validation statuses ahead of timeout message fallbacks", () => {
    expect(
      mapMaritimeError(
        Object.assign(new Error("timeoutSeconds must be at least 1"), {
          status: 422,
        })
      )
    ).toMatchObject({ code: "Validation", timedOut: false });
    expect(
      mapMaritimeError(
        Object.assign(new Error("deadline expired"), {
          status: 400,
          code: "command_timeout",
        })
      )
    ).toMatchObject({ code: "Timeout" });
  });
  it("preserves the timeout for a reader that starts after late process cleanup", async () => {
    const h = await maritime({}).create({}, ctx);
    state.startupDelay = 50;
    const execution = h.exec("sleep 30", { timeoutMs: 10 }, ctx);
    await pause(100);
    await expect(execution.pid).rejects.toMatchObject({
      code: "Timeout",
      aborted: false,
    });
    await expect(async () => {
      for await (const _ of execution) {
        /* consume */
      }
    }).rejects.toMatchObject({ code: "Timeout", aborted: false });
    await h.destroy(ctx);
  });
  it("validates native timeout extension and updates its deadline", async () => {
    const h = await maritime({ timeLimitMinutes: 30 }).create({}, ctx);
    const before = state.vms.get(h.id)?.expiresAt;
    await h.setTimeout?.(600_000, ctx);
    const after = state.vms.get(h.id)?.expiresAt;
    expect(
      before && after && Date.parse(before) - Date.parse(after)
    ).toBeGreaterThan(19 * 60_000);
    const { Maritime } = await import("maritime-sdk");
    const api = new Maritime({ apiKey: "mk_offline" });
    await expect(
      api.ephemeral.extendEphemeral(h.id, { timeLimitMinutes: 4 })
    ).rejects.toBeDefined();
    // Omitting the field is valid upstream and selects its default.
    expect(
      (await api.ephemeral.extendEphemeral(h.id, {})).expiresAt
    ).not.toBeNull();
    await h.destroy(ctx);
  });
  it("distinguishes every native egress mode and allow-list hosts", async () => {
    const h = await maritime({}).create({}, ctx);
    await h.setEgressPolicy?.(
      { mode: "allow-list", domains: ["example.com"] },
      ctx
    );
    expect(state.vms.get(h.id)?.data.network).toEqual({
      egress: "allowlist",
      hosts: ["example.com"],
    });
    await h.setEgressPolicy?.({ mode: "block-all" }, ctx);
    expect(state.vms.get(h.id)?.data.network).toEqual({ egress: "none" });
    await h.setEgressPolicy?.({ mode: "allow-all" }, ctx);
    expect(state.vms.get(h.id)?.data.network).toEqual({ egress: "all" });
    await h.destroy(ctx);
  });
});
