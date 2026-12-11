import { createHash } from "node:crypto";

import type {
  CreateOptions,
  FileInfo as LuxorFileInfo,
  LuxorSandbox,
  ProcessRunHandle,
  ProcessRunOptions,
  ProcessRunResult,
  Session,
  SessionState,
  Snapshot,
  Template,
  Volume,
} from "@luxorai/sandbox";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CallContext,
  DriverHandle,
  OutputEvent,
} from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  luxor,
  luxorCreateOptions,
  luxorNetwork,
  mapLuxorError,
  mapLuxorState,
  metadataTags,
} from "./index.js";

const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
// memory() executes real MiniShell commands over its in-memory filesystem.
const backend = memory();
const calls: { method: string; args: unknown }[] = [];
const sessions = new Map<string, Session>();
const snapshots = new Map<string, { native: Snapshot; handle: DriverHandle }>();
const volumes = new Map<string, Volume>();
const templates = new Map<string, Template>();
let seq = 0;
let lastNative: ProcessRunHandle | undefined;
let timedOut = false;
let splitUtf8 = false;
let createFailure: "ready" | "runtime" | undefined;
let buildFailure = false;
let volumeFailure = false;
const enc = new TextEncoder();
const record = (method: string, args?: unknown) => calls.push({ args, method });

async function sdk<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SandboxError && err.code === "NotFound")
      throw Object.assign(new Error(err.message), {
        name: "FileNotFoundError",
      });
    throw err;
  }
}
function stream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(data);
      c.close();
    },
  });
}
function processHandle(
  mem: DriverHandle,
  argv: string[],
  opts: ProcessRunOptions = {}
): ProcessRunHandle {
  record("run", { argv, opts });
  const exec = mem.exec(
    argv[0] === "sh" && argv[1] === "-c"
      ? argv[2]!
      : argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" "),
    opts,
    ctx
  );
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  let stderr!: ReadableStreamDefaultController<Uint8Array>;
  const out = new ReadableStream<Uint8Array>({
    start(c) {
      stdout = c;
    },
  });
  const err = new ReadableStream<Uint8Array>({
    start(c) {
      stderr = c;
    },
  });
  const result = (async (): Promise<ProcessRunResult> => {
    let exitCode = 0;
    const collected: Record<"stdout" | "stderr", string[]> = {
      stdout: [],
      stderr: [],
    };
    try {
      for await (const e of exec) {
        if (e.type === "exit") {
          exitCode = e.exitCode;
          continue;
        }
        collected[e.type].push(e.data);
        const bytes = enc.encode(e.data);
        const c = e.type === "stdout" ? stdout : stderr;
        if (splitUtf8) {
          for (const byte of bytes) c.enqueue(new Uint8Array([byte]));
        } else c.enqueue(bytes);
      }
      return {
        exitCode,
        stderr: enc.encode(collected.stderr.join("")),
        stdout: enc.encode(collected.stdout.join("")),
        timedOut,
      };
    } finally {
      stdout.close();
      stderr.close();
    }
  })();
  const pid = Promise.resolve(++seq);
  const handle = {
    then: result.then.bind(result),
    pid,
    stdout: out,
    stderr: err,
    stdin: new WritableStream<Uint8Array>({
      write: (d) => exec.writeStdin?.(d),
      close: () => {
        record("stdin.close");
        return exec.closeStdin?.();
      },
    }),
    kill: async () => {
      record("kill");
      await exec.kill();
    },
    signal: async (sig: string) => {
      record("signal", sig);
      await exec.kill(sig);
    },
  } satisfies ProcessRunHandle;
  lastNative = handle;
  return handle;
}
function makeSession(mem: DriverHandle, config: CreateOptions = {}): Session {
  const exposed = new Map<number, { port: number; previewUrl: string }>();
  const native = {
    id: mem.id,
    name: config.name ?? "",
    state: "RUNNING" as SessionState,
    runtimeState: "READY" as Session["runtimeState"],
    metadata: config.metadata ?? {},
    tags: config.tags ?? [],
    volumeMounts: config.volumes ?? [],
    timeoutAt: new Date(Date.now() + (config.maxDurationMs ?? 1_800_000)),
    sticky: false,
    inboundEnabled: config.allowInbound ?? true,
    refresh: async () => {
      record("refresh", mem.id);
      if (!sessions.has(mem.id))
        throw Object.assign(new Error("missing"), {
          name: "SessionNotFoundError",
        });
    },
    waitReady: async () => {},
    close: async () => {
      record("close", mem.id);
      await mem.destroy(ctx);
      native.state = "TERMINATED";
    },
    pause: async () => {
      await mem.pause!(ctx);
      native.state = "PAUSED";
    },
    resume: async () => {
      await mem.resume!(ctx);
      native.state = "RUNNING";
    },
    update: async (o) => {
      record("update", o);
      native.timeoutAt = new Date(Date.now() + (o.maxDurationMs ?? 0));
    },
    run: (argv, opts) => processHandle(mem, argv, opts),
    readFileStream: (p) => sdk(async () => stream(await mem.readFile(p, ctx))),
    writeFileStream: (p, data) =>
      sdk(async () => {
        await mem.writeFile(
          p,
          new Uint8Array(await new Response(data).arrayBuffer()),
          ctx
        );
      }),
    stat: (p) =>
      sdk(async () => {
        const f = await mem.stat!(p, ctx);
        return {
          isDir: f.type === "dir",
          mode: 0o644,
          modifiedUnixNs: 0n,
          path: p,
          size: BigInt(f.size),
        } satisfies LuxorFileInfo;
      }),
    list: (p, opts) =>
      sdk(async () => {
        record("fs.list", opts);
        return (await mem.listDir!(p, ctx)).map((f) => ({
          isDir: f.type === "dir",
          mode: 0o644,
          modifiedUnixNs: 0n,
          path: f.path,
          size: 0n,
        }));
      }),
    mkdir: async (p) => {
      await mem.mkdir!(p, true, ctx);
    },
    remove: (p) =>
      sdk(async () => {
        await mem.remove!(p, true, ctx);
      }),
    exposePort: async (port) => {
      record("exposePort", port);
      const p = { port, previewUrl: `https://${port}-${mem.id}.luxor.test` };
      exposed.set(port, p);
      return p;
    },
    unexposePort: async (port) => {
      exposed.delete(port);
    },
    listExposedPorts: async () => [...exposed.values()],
    metrics: async () => ({
      cpu: {
        averagePercent: 12,
        coveragePercent: 100,
        limitCores: 2,
        observedDurationMs: 1000,
        sampleCount: 1,
      },
      memory: {
        averageBytes: 1024 ** 2,
        coveragePercent: 100,
        limitBytes: 4 * 1024 ** 3,
        observedDurationMs: 1000,
        sampleCount: 1,
      },
      requestedWindowMs: 1000,
      sessionId: mem.id,
      windowEnd: new Date(),
    }),
    fork: async (opts) =>
      (await mem.fork!(opts?.count ?? 1, ctx)).map((child) =>
        makeSession(child, config)
      ),
  } satisfies Pick<
    Session,
    | "id"
    | "name"
    | "state"
    | "runtimeState"
    | "metadata"
    | "tags"
    | "volumeMounts"
    | "timeoutAt"
    | "sticky"
    | "inboundEnabled"
    | "refresh"
    | "waitReady"
    | "close"
    | "pause"
    | "resume"
    | "update"
    | "run"
    | "readFileStream"
    | "writeFileStream"
    | "stat"
    | "list"
    | "mkdir"
    | "remove"
    | "exposePort"
    | "unexposePort"
    | "listExposedPorts"
    | "metrics"
    | "fork"
  >;
  // Only the consumed public SDK members are faked; satisfies checks every signature above.
  const session = native as Session;
  sessions.set(session.id, session);
  return session;
}
vi.mock("@luxorai/sandbox", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@luxorai/sandbox")>();
  class FakeClient {
    constructor(options: unknown) {
      record("constructor", options);
    }
    create: LuxorSandbox["create"] = async (config = {}) => {
      record("create", config);
      let mem: DriverHandle;
      if (config.snapshotId) {
        const source = snapshots.get(config.snapshotId);
        if (!source) throw new Error("unknown snapshot");
        const children = await source.handle.fork!(1, ctx);
        mem = children[0]!;
      } else
        mem = await backend.create(
          { env: config.env, metadata: config.metadata, name: config.name },
          ctx
        );
      const session = makeSession(mem!, config);
      if (createFailure === "ready")
        throw new actual.WaitReadyFailedError("not ready", session);
      if (createFailure === "runtime")
        throw new actual.TemplateRuntimeFailedError("runtime failed", session);
      return session;
    };
    get: LuxorSandbox["get"] = async (id) => {
      const session = sessions.get(id);
      if (!session)
        throw Object.assign(new Error("missing"), {
          name: "SessionNotFoundError",
        });
      return session;
    };
    list: LuxorSandbox["list"] = async (opts) => {
      record("list", opts);
      return [...sessions.values()].filter(
        (s) =>
          (opts?.includeTerminated || s.state !== "TERMINATED") &&
          (opts?.tags ?? []).every((tag) => s.tags.includes(tag))
      );
    };
    whoAmI: LuxorSandbox["whoAmI"] = async () => {
      record("whoAmI");
      return { ownerId: "ws", ownerType: "workspace", workspaces: [] };
    };
    close = () => record("client.close");
    createSnapshotAndWait: LuxorSandbox["createSnapshotAndWait"] = async (
      id,
      opts
    ) => {
      const source = sessions.get(id)!;
      const native: Snapshot = {
        baseImageId: "base",
        compressedBytes: 10,
        cpuCores: 2,
        createdAt: new Date(),
        diskSizeGb: 5,
        durabilityState: "DURABLE",
        hasRuntimeSecrets: false,
        id: `snap-${++seq}`,
        memoryBytes: 4096,
        memoryMb: 4096,
        name: opts?.name ?? "",
        rawImageAvailable: true,
        sessionId: id,
        sizeBytes: 100,
        state: "READY",
        tags: [],
        type: "USER",
        workspaceId: "ws",
      };
      const mem = await backend.connect(source.id, ctx);
      const [clone] = await mem.fork!(1, ctx);
      snapshots.set(native.id, { handle: clone!, native });
      return native;
    };
    listSessionSnapshots: LuxorSandbox["listSessionSnapshots"] = async (id) =>
      [...snapshots.values()]
        .map((s) => s.native)
        .filter((s) => s.sessionId === id);
    deleteSnapshot: LuxorSandbox["deleteSnapshot"] = async (id) => {
      const s = snapshots.get(id)!.native;
      snapshots.delete(id);
      return s;
    };
    createVolume: LuxorSandbox["createVolume"] = async (opts) => {
      const v: Volume = {
        createdAt: new Date(),
        id: `vol-${++seq}`,
        name: opts.name,
        sizeBytes: opts.sizeBytes,
        state: "AVAILABLE",
        tags: [],
        updatedAt: new Date(),
        workspaceId: "ws",
      };
      volumes.set(v.id, v);
      return v;
    };
    waitVolumeReady: LuxorSandbox["waitVolumeReady"] = async (id) => {
      if (volumeFailure) throw new Error("volume never ready");
      return volumes.get(id)!;
    };
    listVolumes: LuxorSandbox["listVolumes"] = async () => [
      ...volumes.values(),
    ];
    deleteVolume: LuxorSandbox["deleteVolume"] = async (id) => {
      volumes.delete(id);
    };
    createTemplate: LuxorSandbox["createTemplate"] = async (opts) => {
      const t: Template = {
        baseImageId: "base",
        createdAt: new Date(),
        definitionMode: "TYPED",
        envVars: {},
        id: `tpl-${++seq}`,
        name: opts.name,
        ownerId: "ws",
        ownerType: "workspace",
        parentWorkspaceId: "",
        setupScript: "",
        spec: opts.spec,
        specHash: "hash",
        startCmd: "",
        tags: opts.tags ?? [],
        updatedAt: new Date(),
        visibility: "PRIVATE",
        workspaceId: "ws",
      };
      record("createTemplate", opts);
      templates.set(t.id, t);
      return t;
    };
    buildTemplate: LuxorSandbox["buildTemplate"] = async (ref, opts) => {
      const t = templates.get(typeof ref === "string" ? ref : ref.id)!;
      if (buildFailure) throw new Error("build failed");
      await opts?.onEvent?.({
        data: "building",
        phase: "build",
        stream: "stdout",
        timestamp: new Date(),
        type: "log",
      });
      const build: Awaited<ReturnType<LuxorSandbox["buildTemplate"]>> = {
        buildLogArtifactId: "",
        buildLogTail: "",
        buildLogTruncated: false,
        completedAt: new Date(),
        error: "",
        events: [],
        id: `build-${++seq}`,
        imageDigest: "sha256:abc",
        imageDigestRef: `private/${t.id}@sha256:abc`,
        sessionId: "",
        snapshotId: "snap",
        specHash: "hash",
        startedAt: new Date(),
        state: "READY",
        templateId: t.id,
        version: 1,
      };
      t.latestBuild = build;
      return build;
    };
    deleteTemplate: LuxorSandbox["deleteTemplate"] = async (ref) => {
      const id = typeof ref === "string" ? ref : ref.id;
      const t = templates.get(id)!;
      templates.delete(id);
      return t;
    };
    listTemplates: LuxorSandbox["listTemplates"] = async () => [
      ...templates.values(),
    ];
  }
  return { ...actual, LuxorSandbox: FakeClient };
});

beforeEach(() => {
  calls.length = 0;
  sessions.clear();
  snapshots.clear();
  volumes.clear();
  templates.clear();
  timedOut = false;
  splitUtf8 = false;
  createFailure = undefined;
  buildFailure = false;
  volumeFailure = false;
});

describe("Luxor offline conformance", () => {
  it("passes the full live-mode suite through the typed MiniShell SDK fake", async () => {
    const report = await runConformance(luxor({ apiKey: "lx_fake" }), {
      live: true,
      template: { source: { image: "sandbox" } },
    });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.passed).toBe(true);
    console.info(`Luxor conformance: ${report.checks.length} checks passed`);
  }, 30_000);
});

describe("spec and state mapping", () => {
  it("maps full supported specs and case-sensitive metadata tags", () => {
    const spec = luxorCreateOptions(
      {
        env: { A: "b" },
        lifecycle: { maxAgeMs: 1234 },
        metadata: { Branch: "Main 🦆" },
        name: "test",
        network: {
          mode: "allow-list",
          domains: ["github.com"],
          cidrs: ["1.1.1.1/32"],
        },
        ports: [3000],
        resources: { vcpus: 4, memoryMB: 8192, diskMB: 6144 },
        secrets: [{ name: "token", envVar: "TOKEN", value: "secret" }],
        templateRef: { id: "image", provider: "luxor", raw: {} },
        volumes: [{ id: "vol", mountPath: "/data", readOnly: true }],
      },
      { ...ctx, idempotencyKey: "retry" }
    );
    expect(spec).toMatchObject({
      allowInbound: true,
      allowOutbound: true,
      cpuCores: 4,
      diskSizeGb: 6,
      env: { A: "b", TOKEN: "secret" },
      image: "image",
      maxDurationMs: 1234,
      memoryMb: 8192,
      metadata: { Branch: "Main 🦆" },
      volumes: [{ volumeId: "vol", mountPath: "/data", readOnly: true }],
    });
    expect(spec.tags).toContain(metadataTags({ Branch: "Main 🦆" })[0]);
    expect(spec.tags).not.toContain(metadataTags({ Branch: "main 🦆" })[0]);
    expect(
      luxorCreateOptions({ fromSnapshot: "snap" }, ctx, { image: "default" })
        .snapshotId
    ).toBe("snap");
    expect(
      luxorCreateOptions({ fromSnapshot: "snap" }, ctx, { image: "default" })
        .image
    ).toBeUndefined();
  });
  it.each([
    { region: "us" },
    { resources: { gpuCount: 1 } },
    { resources: { shmMB: 1024 } },
    { lifecycle: { idleTimeoutMs: 1000 } },
    { lifecycle: { autoResume: true } },
    { lifecycle: { onIdle: "destroy" as const } },
    { previewVisibility: "private" as const },
    { secrets: [{ name: "named" }] },
    { secrets: [{ name: "secret", mode: "egress" as const }] },
    {
      network: {
        mode: "allow-all" as const,
        inject: [{ domains: ["x"], headers: { a: "b" } }],
      },
    },
    { network: { mode: "allow-all" as const, deny: { domains: ["x"] } } },
  ])("rejects unsupported input before creating: %j", async (spec) => {
    await expect(luxor().create(spec, ctx)).rejects.toMatchObject({
      code: "NotSupported",
    });
    expect(calls).toEqual([]);
  });
  it.each([0, -1, Infinity, Number.NaN, 86_400_001])(
    "rejects invalid max age %s",
    (maxAgeMs) => {
      expect(() =>
        luxorCreateOptions({ lifecycle: { maxAgeMs } }, ctx)
      ).toThrow();
    }
  );
  it("does not turn an empty allowlist into unrestricted egress", () => {
    expect(luxorNetwork({ mode: "allow-list", domains: [] })).toEqual({
      allowOutbound: false,
    });
  });
  it.each([
    ["UNSPECIFIED", "unknown"],
    ["CREATING", "creating"],
    ["RUNNING", "running"],
    ["PAUSING", "suspending"],
    ["PAUSED", "paused"],
    ["RESUMING", "creating"],
    ["USER_SHUTDOWN", "stopped"],
    ["TERMINATING", "destroyed"],
    ["TERMINATED", "destroyed"],
  ] satisfies [SessionState, string][])("maps %s to %s", (state, expected) =>
    expect(mapLuxorState(state)).toBe(expected)
  );
});

describe("SDK behavior and edges", () => {
  it("uses the published SDK pagination implementation across all page tokens", async () => {
    const actual =
      await vi.importActual<typeof import("@luxorai/sandbox")>(
        "@luxorai/sandbox"
      );
    const tokens: string[] = [];
    const rpcList: Session["rpcClient"]["listWorkspaceSandboxes"] = async (
      request
    ) => {
      tokens.push(request.pageToken ?? "");
      return {
        $typeName: "tenki.sandbox.v1.ListWorkspaceSandboxesResponse",
        sessions: [],
        searchHits: [],
        nextPageToken: tokens.length === 1 ? "second-page" : "",
      };
    };
    const c = new actual.LuxorSandbox({ apiKey: "lx_fake" });
    // Replace only transport I/O. The actual SDK owns pagination and token validation.
    Object.defineProperty(c, "rpcClient", {
      value: { listWorkspaceSandboxes: rpcList },
    });
    try {
      expect(await c.list()).toEqual([]);
    } finally {
      c.close();
    }
    expect(tokens).toEqual(["", "second-page"]);
  });
  it.each(["ready", "runtime"] as const)(
    "cleans up a session admitted before %s failure",
    async (failure) => {
      createFailure = failure;
      await expect(luxor().create({}, ctx)).rejects.toThrow();
      expect([...sessions.values()].map((s) => s.state)).toEqual([
        "TERMINATED",
      ]);
    }
  );
  it("cleans up children on a typed partial fork failure", async () => {
    const actual =
      await vi.importActual<typeof import("@luxorai/sandbox")>(
        "@luxorai/sandbox"
      );
    const p = luxor();
    const parent = await p.create({}, ctx);
    const child = await p.create({}, ctx);
    vi.spyOn(parent.raw, "fork").mockRejectedValueOnce(
      new actual.ForkFailedError("partial", "snap", [child.raw])
    );
    await expect(parent.fork!(2, ctx)).rejects.toThrow("partial");
    expect(child.raw.state).toBe("TERMINATED");
    expect(parent.raw.state).toBe("RUNNING");
  });
  it("builds a valid real SDK recipe and supports snapshot templates", async () => {
    const p = luxor();
    const ref = await p.templates!.build(
      {
        cacheKey: "abc",
        name: "agent",
        source: { snapshot: "00000000-0000-4000-8000-000000000001" },
        env: { MODE: "agent" },
        resources: { vcpus: 2, memoryMB: 512, diskMB: 5120 },
        workdir: "/home/tenki",
        startCmd: "node server.js",
        readyCmd: "true",
      },
      { onEvent: () => {} },
      ctx
    );
    expect([...templates.values()][0]?.spec?.validate()).toEqual([]);
    expect(ref).toMatchObject({ cacheKey: "abc", name: "agent" });
    expect(await p.templates!.lookup("abc", ctx)).toMatchObject({ id: ref.id });
    await expect(
      p.templates!.build(
        {
          cacheKey: "docker",
          name: "bad",
          source: { dockerfile: "FROM node" },
        },
        { onEvent: () => {} },
        ctx
      )
    ).rejects.toMatchObject({ code: "NotSupported" });
  });

  it("fetches live state and actually terminates on destroy", async () => {
    const h = await luxor().create({}, ctx);
    h.raw.state = "PAUSED";
    expect((await h.getInfo(ctx)).state).toBe("paused");
    await h.destroy(ctx);
    expect(h.raw.state).toBe("TERMINATED");
    expect(calls.some((c) => c.method === "close")).toBe(true);
  });
  it("filters after the SDK's fully paginated list and then applies limit", async () => {
    const p = luxor();
    for (let i = 0; i < 151; i++) {
      const h = await p.create({ metadata: { Branch: "Main" } }, ctx);
      h.raw.state = i < 150 ? "PAUSED" : "RUNNING";
    }
    const result = [];
    for await (const s of p.list!(
      { metadata: { Branch: "Main" }, state: "running", limit: 1 },
      ctx
    ))
      result.push(s);
    expect(result).toHaveLength(1);
    expect(calls.findLast((c) => c.method === "list")?.args).toMatchObject({
      tags: metadataTags({ Branch: "Main" }),
    });
    const empty = [];
    for await (const s of p.list!({ limit: 0 }, ctx)) empty.push(s);
    expect(empty).toEqual([]);
  });
  it("deduplicates concurrent creates and retries by deterministic tags", async () => {
    const p = luxor();
    const idem = { ...ctx, idempotencyKey: "key" };
    const [a, b] = await Promise.all([p.create({}, idem), p.create({}, idem)]);
    const c = await p.create({}, idem);
    expect([b.id, c.id]).toEqual([a.id, a.id]);
    expect(calls.filter((c) => c.method === "create")).toHaveLength(1);
  });
  it("re-exposes ports when a retry reuses a session from a dead attempt", async () => {
    const p = luxor();
    const idem = { ...ctx, idempotencyKey: "ports-key" };
    await p.create({}, idem);
    const reused = await p.create({ ports: [3000, 4000] }, idem);
    expect(calls.filter((c) => c.method === "create")).toHaveLength(1);
    expect((await reused.listPorts!(ctx)).map((x) => x.port)).toEqual([
      3000, 4000,
    ]);
  });
  it("closes stdin for run() unless the caller writes, and keeps it for spawn()", async () => {
    const h = await luxor().create({}, ctx);
    const closes = () => calls.filter((c) => c.method === "stdin.close").length;
    await h.exec("echo hi", {}, ctx).pid;
    await new Promise((r) => setTimeout(r, 5));
    expect(closes()).toBe(1);
    const proc = h.exec("sleep 30", {}, ctx);
    await proc.writeStdin!(enc.encode("x"));
    await new Promise((r) => setTimeout(r, 5));
    expect(closes()).toBe(1);
    await proc.kill();
    const bg = await h.spawn!("sleep 30", {}, ctx);
    await new Promise((r) => setTimeout(r, 5));
    expect(closes()).toBe(1);
    await bg.kill();
  });
  it("deletes a template record when its build fails so the name can be reused", async () => {
    const p = luxor();
    buildFailure = true;
    const spec = {
      cacheKey: "k1",
      name: "tpl",
      source: { image: "sandbox" },
    } as const;
    const opts = { onEvent: () => {} };
    await expect(p.templates!.build(spec, opts, ctx)).rejects.toThrow(
      "build failed"
    );
    expect(templates.size).toBe(0);
    buildFailure = false;
    await expect(p.templates!.build(spec, opts, ctx)).resolves.toMatchObject({
      cacheKey: "k1",
    });
  });
  it("deletes a volume that never became ready", async () => {
    const p = luxor();
    volumeFailure = true;
    await expect(
      p.volumes!.create({ name: "v", sizeMB: 1024 }, ctx)
    ).rejects.toThrow("volume never ready");
    expect(volumes.size).toBe(0);
  });
  it("verify calls identity only and dispose closes the client", async () => {
    const p = luxor();
    await p.verify!(ctx);
    await p.dispose!();
    expect(calls.map((c) => c.method)).toEqual([
      "constructor",
      "whoAmI",
      "client.close",
    ]);
  });
  it("keeps split UTF-8 intact, streams stderr separately, and passes exec options", async () => {
    splitUtf8 = true;
    const client = createSandboxClient({ provider: luxor(), telemetry: false });
    const s = await client.create();
    const r = await s.commands.run("echo '🦆'; echo err >&2; exit 7", {
      cwd: "/tmp",
      env: { X: "Y" },
      timeoutMs: 456,
    });
    expect(r).toMatchObject({ exitCode: 7, stderr: "err\n", stdout: "🦆\n" });
    expect(calls.findLast((c) => c.method === "run")?.args).toMatchObject({
      opts: { cwd: "/tmp", env: { X: "Y" }, timeoutMs: 456, streamOnly: true },
    });
  });
  it("converts a provider timeout even with exit code 0", async () => {
    timedOut = true;
    const s = await createSandboxClient({
      provider: luxor(),
      telemetry: false,
    }).create();
    await expect(s.commands.run("true")).rejects.toMatchObject({
      code: "Timeout",
    });
  });
  it("supports writable stdin and native signaling", async () => {
    const h = await luxor().create({}, ctx);
    const proc = h.exec("sleep 30", {}, ctx);
    await proc.writeStdin!(enc.encode("input"));
    await proc.closeStdin!();
    await proc.kill("SIGTERM");
    const events: OutputEvent[] = [];
    for await (const e of proc) events.push(e);
    expect(events.at(-1)).toMatchObject({ type: "exit" });
    expect(
      calls.some((c) => c.method === "signal" && c.args === "SIGTERM")
    ).toBe(true);
    expect(lastNative).toBeDefined();
  });
  it("round-trips files over the SDK's 32 MiB unary limit through streams", async () => {
    const h = await luxor().create({}, ctx);
    const bytes = new Uint8Array(33 * 1024 ** 2);
    bytes[0] = 255;
    bytes[bytes.length - 1] = 128;
    await h.writeFile("/tmp/large", bytes, ctx);
    const read = await h.readFile("/tmp/large", ctx);
    expect(read.length).toBe(bytes.length);
    expect(createHash("sha256").update(read).digest("hex")).toBe(
      createHash("sha256").update(bytes).digest("hex")
    );
  });
  it("rejects filesystem-only snapshots and forks with volumes", async () => {
    const h = await luxor().create(
      { volumes: [{ id: "v", mountPath: "/data" }] },
      ctx
    );
    await expect(
      h.snapshot!({ mode: "filesystem" }, ctx)
    ).rejects.toMatchObject({ code: "NotSupported" });
    await expect(h.fork!(1, ctx)).rejects.toMatchObject({
      code: "NotSupported",
    });
    await expect(h.fork!(11, ctx)).rejects.toMatchObject({
      code: "Validation",
    });
    const snap = await h.snapshot!({}, ctx);
    expect(snap.includesMemory).toBe(true);
  });
  it("returns public previews and rejects private requests", async () => {
    const p = luxor();
    const h = await p.create({ ports: [3000] }, ctx);
    expect(await h.listPorts!(ctx)).toMatchObject([
      { port: 3000, auth: { type: "public" } },
    ]);
    await expect(
      h.exposePort!(3000, { private: true }, ctx)
    ).rejects.toMatchObject({ code: "NotSupported" });
    await h.setTimeout!(1000, ctx);
    expect(calls.findLast((c) => c.method === "update")?.args).toEqual({
      maxDurationMs: 1000,
      sticky: false,
    });
  });
  it("creates, looks up and deletes real-shaped volume records", async () => {
    const p = luxor();
    const v = await p.volumes!.create({ name: "data", sizeMB: 2 }, ctx);
    expect(v.sizeMB).toBe(2);
    expect((await p.volumes!.get("data", ctx))?.id).toBe(v.id);
    await p.volumes!.delete(v.id, ctx);
    expect(await p.volumes!.get(v.id, ctx)).toBeUndefined();
    await expect(
      p.volumes!.create({ name: "bad", sizeMB: 0 }, ctx)
    ).rejects.toMatchObject({ code: "Validation" });
  });
});

describe("errors", () => {
  it.each([
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [404, "NotFound"],
    [409, "Conflict"],
    [429, "QuotaExceeded"],
    [504, "Timeout"],
  ])("maps HTTP %s", (status, code) =>
    expect(
      mapLuxorError(Object.assign(new Error("failure"), { status }))?.code
    ).toBe(code)
  );
  it.each([
    [16, "Unauthorized"],
    [7, "Unauthorized"],
    [5, "NotFound"],
    [6, "Conflict"],
    [8, "QuotaExceeded"],
    [4, "Timeout"],
  ])("maps Connect code %s", (rpcCode, code) =>
    expect(
      mapLuxorError(Object.assign(new Error("failure"), { code: rpcCode }))
        ?.code
    ).toBe(code)
  );
  it.each([
    ["MissingAuthTokenError", "Unauthorized"],
    ["QuotaExceededError", "QuotaExceeded"],
    ["RateLimitedError", "QuotaExceeded"],
    ["SessionNotFoundError", "NotFound"],
    ["VolumeInUseError", "Conflict"],
    ["CommandTimeoutError", "Timeout"],
  ])("maps named SDK %s", (name, code) => {
    const e = mapLuxorError(Object.assign(new Error("failure"), { name }));
    expect(e?.code).toBe(code);
    if (code === "QuotaExceeded") expect(e?.retryable).toBe(true);
  });
});
