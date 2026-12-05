import type {
  Sandbox as NativeSandbox,
  SandboxClient as NativeClient,
  SandboxClientOptions,
  SandboxCreateRequest,
  SandboxGetRequest,
  SandboxGetInfoRequest,
  SandboxUpdateRequest,
  SandboxDeleteRequest,
  SandboxListRequest,
  SandboxInfo,
  SandboxProcessInfo,
  SandboxProcessExecStreamRequest,
  SandboxProcessExecEvent,
  SandboxPreviewInfo,
  SandboxPreviewCreateRequest,
  SandboxPreviewUpdateRequest,
  SandboxPreviewCreateTokenRequest,
  SandboxPreviewDeleteRequest,
  SandboxPreviewListRequest,
  VolumeInfo,
  VolumeCreateRequest,
  ImageInfo,
  ImagePushRequest,
  ImageGetInfoRequest,
  ImageListRequest,
  ImageDeleteRequest,
  VolumeGetInfoRequest,
  VolumeListRequest,
  VolumeDeleteRequest,
} from "@basetenlabs/sandbox";
import { beforeEach, expect, it, vi } from "vitest";

import { AsyncQueue, resolveFlags, SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  DriverHandle,
  DriverExec,
  OutputEvent,
  ResolvedSandboxSpec,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
// memory executes commands with MiniShell over its in-memory filesystem.
import { memory } from "../memory/index.js";
import {
  baseten,
  basetenCreateRequest,
  basetenName,
  mapBasetenError,
  mapBasetenState,
} from "./index.js";

type Proc = NativeSandbox["process"];
const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const backend = memory();
const records = new Map<
  string,
  { info: SandboxInfo; handle: DriverHandle; sb: FakeSandbox }
>();
const creates: SandboxCreateRequest[] = [];
const processRequests: SandboxProcessExecStreamRequest[] = [];
const clients: SandboxClientOptions[] = [];
const images = new Map<string, ImageInfo>();
const volumes = new Map<string, VolumeInfo>();
const pushes: ImagePushRequest[] = [];
const lists: (SandboxListRequest | undefined)[] = [];
let failList = false;
function missing(): never {
  throw Object.assign(new Error("not found"), { status: 404 });
}
function checked<T>(value: T | undefined): T {
  if (value === undefined) missing();
  return value;
}
function processInfo(name: string, command: string): SandboxProcessInfo {
  return {
    pid: name,
    name,
    command,
    status: "running",
    exitCode: 0,
    stdout: "",
    stderr: "",
    logs: "",
    workingDir: "/",
    startedAt: new Date(),
    stdin: true,
  };
}
class FakeSandbox {
  readonly name: string;
  readonly url = "https://sandbox.example";
  readonly fs: Pick<
    NativeSandbox["fs"],
    "readBytes" | "writeBytes" | "mkdir" | "list" | "remove" | "watch"
  >;
  readonly process: Pick<
    Proc,
    | "execStream"
    | "get"
    | "kill"
    | "stop"
    | "list"
    | "writeStdin"
    | "closeStdin"
  >;
  readonly previews: Pick<
    NativeSandbox["previews"],
    "create" | "update" | "createToken" | "delete" | "list"
  >;
  processes = new Map<
    string,
    { info: SandboxProcessInfo; driver: DriverExec }
  >();
  previewRecords = new Map<string, SandboxPreviewInfo>();
  constructor(name: string, h: DriverHandle) {
    this.name = name;
    this.fs = {
      readBytes: async ({ path }) => h.readFile(path, ctx()),
      writeBytes: async ({ path, content }) =>
        h.writeFile(
          path,
          content instanceof Uint8Array
            ? content
            : new Uint8Array(await content.arrayBuffer()),
          ctx()
        ),
      mkdir: async ({ path }) => h.mkdir!(path, true, ctx()),
      list: async ({ path }) => {
        const entries = await h.listDir!(path, ctx());
        const files = await Promise.all(
          entries
            .filter((e) => e.type === "file")
            .map(async (e) => ({
              name: e.name,
              path: e.path,
              sizeBytes: (await h.stat!(e.path, ctx())).size,
              permissions: "0644",
              owner: "root",
              group: "root",
              lastModified: new Date(),
            }))
        );
        return {
          name: path,
          path,
          files,
          subdirectories: entries
            .filter((e) => e.type === "dir")
            .map((e) => ({ name: e.name, path: e.path })),
        };
      },
      remove: async ({ path, recursive }) =>
        h.remove!(path, recursive ?? false, ctx()),
      async *watch({ callOptions }) {
        await new Promise<void>((resolve) => {
          if (callOptions?.signal?.aborted) resolve();
          else
            callOptions?.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
        });
        yield* [];
      },
    };
    this.process = {
      execStream: ({
        command,
        name: procName,
        workingDir,
        env,
        timeoutMs,
        ...rest
      }) => {
        const id = procName ?? crypto.randomUUID();
        processRequests.push({
          command,
          name: id,
          workingDir,
          env,
          timeoutMs,
          ...rest,
        });
        const queue = new AsyncQueue<SandboxProcessExecEvent>();
        const input: Uint8Array[] = [];
        const events = new AsyncQueue<OutputEvent>();
        let catStarted = false;
        const runCat = async () => {
          if (catStarted) return;
          catStarted = true;
          const content = new Uint8Array(
            input.reduce((n, b) => n + b.length, 0)
          );
          let offset = 0;
          for (const b of input) {
            content.set(b, offset);
            offset += b.length;
          }
          for await (const e of h.exec(
            command,
            { stdin: content, cwd: workingDir, env, timeoutMs },
            ctx()
          ))
            events.push(e);
          events.close();
        };
        const driver: DriverExec =
          command === "cat"
            ? {
                pid: Promise.resolve(id),
                kill: async () => {
                  events.push({ type: "exit", exitCode: 137 });
                  events.close();
                },
                writeStdin: async (data) => {
                  input.push(data);
                },
                closeStdin: runCat,
                [Symbol.asyncIterator]: () => events.iterator(),
              }
            : h.exec(command, { cwd: workingDir, env, timeoutMs }, ctx());
        const p = processInfo(id, command);
        this.processes.set(id, { info: p, driver });
        void (async () => {
          try {
            for await (const event of driver) {
              if (event.type === "stdout" || event.type === "stderr") {
                p[event.type] += event.data;
                p.logs += event.data;
                queue.push({
                  type: "output",
                  stream: event.type,
                  text: event.data,
                });
              } else if (event.type === "exit") {
                p.exitCode = event.exitCode;
                p.status = event.exitCode === 0 ? "completed" : "failed";
                p.completedAt = new Date();
                queue.push({ type: "exit", process: { ...p } });
              }
            }
            queue.close();
          } catch (error) {
            queue.fail(error);
          }
        })();
        return queue.iterator();
      },
      get: async ({ identifier }) =>
        checked(this.processes.get(identifier)).info,
      kill: async ({ identifier }) => {
        const p = checked(this.processes.get(identifier));
        await p.driver.kill();
      },
      stop: async ({ identifier }) => {
        const p = checked(this.processes.get(identifier));
        await p.driver.kill("SIGTERM");
      },
      list: async () => [...this.processes.values()].map((p) => p.info),
      writeStdin: async ({ identifier, data }) => {
        const p = checked(this.processes.get(identifier));
        await p.driver.writeStdin!(
          typeof data === "string" ? new TextEncoder().encode(data) : data
        );
      },
      closeStdin: async ({ identifier }) => {
        const p = checked(this.processes.get(identifier));
        await p.driver.closeStdin?.();
      },
    };
    this.previews = {
      create: async (r: SandboxPreviewCreateRequest) => {
        const n = r.name ?? "preview";
        const old = this.previewRecords.get(n);
        if (old && r.createIfNotExists) return old;
        const p: SandboxPreviewInfo = {
          name: n,
          port: r.port,
          public: r.public ?? false,
          status: "DEPLOYED",
          url: `https://${n}.preview.example`,
          requestHeaders: {},
          responseHeaders: {},
        };
        this.previewRecords.set(n, p);
        return p;
      },
      update: async (r: SandboxPreviewUpdateRequest) => {
        const p = checked(this.previewRecords.get(r.name));
        if (r.public !== undefined) p.public = r.public;
        return p;
      },
      createToken: async (r: SandboxPreviewCreateTokenRequest) => ({
        name: "token",
        token: "preview-secret",
        expiresAt: r.expiresAt,
        expired: false,
      }),
      delete: async (r: SandboxPreviewDeleteRequest) => {
        const p = checked(this.previewRecords.get(r.name));
        this.previewRecords.delete(r.name);
        return p;
      },
      async *list(_r?: SandboxPreviewListRequest) {
        yield* [];
      },
    };
    const previewRecords = this.previewRecords;
    this.previews.list = async function* list() {
      yield* previewRecords.values();
    };
  }
}
class FakeClient {
  constructor(options: SandboxClientOptions) {
    clients.push(options);
  }
  async create(r: SandboxCreateRequest = {}) {
    creates.push(r);
    const name = r.name ?? `sandbox-${crypto.randomUUID()}`;
    const old = records.get(name);
    if (old && r.createIfNotExists) return old.sb;
    if (old) throw Object.assign(new Error("exists"), { status: 409 });
    const h = await backend.create(
      {
        name,
        env: Object.fromEntries(
          Object.entries(r.envs ?? {}).map(([k, v]) => [k, v.value])
        ),
        metadata: r.labels,
      },
      ctx()
    );
    const info: SandboxInfo = {
      name,
      status: "DEPLOYED",
      url: "https://sandbox.example",
      envs: r.envs ?? {},
      labels: r.labels ?? {},
      ports: r.ports ?? [],
      volumes: r.volumes ?? [],
      createdAt: new Date(),
      memory: r.memory ?? 4096,
      lifecycle: r.lifecycle,
    };
    const sb = new FakeSandbox(name, h);
    records.set(name, { info, handle: h, sb });
    return sb;
  }
  async get(r: SandboxGetRequest) {
    return checked(records.get("name" in r ? r.name : r.info.name)).sb;
  }
  async getInfo(r: SandboxGetInfoRequest) {
    return { ...checked(records.get(r.name)).info };
  }
  async update(r: SandboxUpdateRequest) {
    const entry = checked(records.get(r.name));
    if (r.lifecycle) entry.info.lifecycle = r.lifecycle;
    return entry.info;
  }
  async delete(r: SandboxDeleteRequest) {
    const entry = checked(records.get(r.name));
    await entry.handle.destroy(ctx());
    records.delete(r.name);
    return { ...entry.info, status: "DELETING" };
  }
  async *list(r?: SandboxListRequest) {
    lists.push(r);
    if (failList) throw Object.assign(new Error("bad key"), { status: 401 });
    for (const v of records.values()) yield v.info;
  }
  withOptions() {
    return this;
  }
  rawApi: Pick<NativeClient["rawApi"], "getSandboxMetrics"> = {
    getSandboxMetrics: async () => ({
      mode: "CURRENT",
      start_epoch_millis: 1000,
      end_epoch_millis: 1000,
      step_seconds: null,
      metric_descriptors: [
        {
          name: "baseten_sandbox_memory_bytes",
          kind: "GAUGE",
          unit_hint: "BYTES",
          label_sets: [{ stat: "avg" }],
        },
        {
          name: "baseten_sandbox_cpu_usage_cores",
          kind: "GAUGE",
          unit_hint: "CORES",
          label_sets: [{ stat: "avg" }],
        },
      ],
      metric_values: [{ start_epoch_millis: 1000, values: [[1_048_576], [1]] }],
    }),
  };
  images = {
    push: async (r: ImagePushRequest) => {
      pushes.push(r);
      const i: ImageInfo = {
        name: r.name,
        status: "BUILT",
        createdAt: new Date(),
      };
      images.set(r.name, i);
      return i;
    },
    getInfo: async (r: ImageGetInfoRequest) => checked(images.get(r.name)),
    async *list(_r?: ImageListRequest) {
      yield* images.values();
    },
    delete: async (r: ImageDeleteRequest) => {
      const i = checked(images.get(r.name));
      images.delete(r.name);
      return i;
    },
  } satisfies Pick<
    NativeClient["images"],
    "push" | "getInfo" | "list" | "delete"
  >;
  volumes = {
    create: async (r: VolumeCreateRequest) => {
      const v: VolumeInfo = {
        name: r.name ?? "volume",
        size: r.size,
        region: r.region ?? "us-pdx-1",
        status: "DEPLOYED",
      };
      volumes.set(v.name, v);
      return v;
    },
    getInfo: async (r: VolumeGetInfoRequest) => checked(volumes.get(r.name)),
    async *list(_r?: VolumeListRequest) {
      yield* volumes.values();
    },
    delete: async (r: VolumeDeleteRequest) => {
      const v = checked(volumes.get(r.name));
      volumes.delete(r.name);
      return v;
    },
  } satisfies Pick<
    NativeClient["volumes"],
    "create" | "getInfo" | "list" | "delete"
  >;
}
vi.mock("@basetenlabs/sandbox", () => ({ SandboxClient: FakeClient }));
beforeEach(() => {
  records.clear();
  creates.length = 0;
  processRequests.length = 0;
  clients.length = 0;
  images.clear();
  volumes.clear();
  pushes.length = 0;
  lists.length = 0;
  failList = false;
});
const provider = () => baseten({ apiKey: "fake", teamId: "team" });
it("passes live:true MiniShell conformance offline", async () => {
  const report = await runConformance(provider(), {
    live: true,
    template: { source: { dockerfile: "FROM baseten/base-image:latest" } },
  });
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(report.passed).toBe(true);
  console.info(
    `Baseten offline conformance: ${report.checks.length} checks passed`
  );
}, 30_000);
it("maps rich create, secrets, lifecycle, volumes, resource table and context", async () => {
  const fetcher: typeof fetch = vi.fn();
  const p = provider();
  await p.create(
    {
      name: "rich",
      template: "custom:tag",
      metadata: { project: "x" },
      env: { A: "b" },
      resources: { vcpus: 6, memoryMB: 16_384 },
      region: "us-pdx-1",
      lifecycle: {
        idleTimeoutMs: 60_000,
        maxAgeMs: 3_600_000,
        onIdle: "destroy",
        autoResume: true,
      },
      secrets: [{ name: "key", value: "secret", envVar: "TOKEN" }],
      network: { mode: "allow-all" },
      ports: [3000],
      volumes: [{ id: "v", mountPath: "/data", readOnly: true }],
    },
    { ...ctx(), fetch: fetcher }
  );
  expect(creates[0]).toMatchObject({
    name: "rich",
    image: "custom:tag",
    memory: 16_384,
    region: "us-pdx-1",
    envs: {
      A: { value: "b", secret: false },
      TOKEN: { value: "secret", secret: true },
    },
    labels: { project: "x" },
    lifecycle: {
      expirationPolicies: [
        { type: "TTL_MAX_AGE", afterMs: 3_600_000, action: "DELETE" },
        { type: "TTL_IDLE", afterMs: 60_000, action: "DELETE" },
      ],
    },
    ports: [{ target: 3000, protocol: "HTTP" }],
    volumes: [{ name: "v", mountPath: "/data", readOnly: true }],
  });
  expect(clients[0]).toMatchObject({
    apiKey: "fake",
    teamId: "team",
    fetch: fetcher,
  });
});
it.each([
  { fromSnapshot: "snap" },
  { resources: { diskMB: 10 } },
  { resources: { shmMB: 10 } },
  { resources: { vcpus: 3 } },
  { resources: { memoryMB: 4096, vcpus: 1 } },
  { resources: { gpu: "A10" } },
  { lifecycle: { autoResume: false } },
  { lifecycle: { onIdle: "pause" } },
  { network: { mode: "block-all" } },
  { network: { mode: "allow-all", deny: { domains: ["x"] } } },
  { secrets: [{ name: "vault" }] },
  { secrets: [{ name: "x", value: "y", mode: "egress" }] },
  {
    volumes: [
      { id: "a", mountPath: "/a" },
      { id: "b", mountPath: "/b" },
    ],
  },
] satisfies ResolvedSandboxSpec[])("rejects unsupported spec %j", (spec) => {
  expect(() => basetenCreateRequest(spec, { apiKey: "x" })).toThrow(
    SandboxError
  );
});
it("uses deterministic retry names and native named get-or-create", async () => {
  const p = provider();
  const c = { ...ctx(), idempotencyKey: "retry-key" };
  const a = await p.create({}, c);
  const b = await p.create({}, c);
  expect(a.id).toBe(b.id);
  expect(a.id).toBe(await basetenName("retry-key"));
  const x = await p.getOrCreate!({ name: "named" }, ctx());
  const y = await p.getOrCreate!({ name: "named" }, ctx());
  expect(x.id).toBe(y.id);
  expect(records.size).toBe(2);
});
it("fetches changing live state and filters after full async iteration", async () => {
  const p = provider();
  const a = await p.create({ name: "a", metadata: { env: "prod" } }, ctx());
  await p.create({ name: "b", metadata: { env: "prod" } }, ctx());
  await p.create({ name: "c", metadata: { env: "dev" } }, ctx());
  checked(records.get(a.id)).info.status = "FAILED";
  expect((await a.getInfo(ctx())).state).toBe("error");
  const out = [];
  for await (const i of p.list!(
    { metadata: { env: "prod" }, state: "running", limit: 1 },
    ctx()
  ))
    out.push(i.id);
  expect(out).toEqual(["b"]);
  const all = [];
  for await (const i of p.list!(undefined, ctx())) all.push(i.id);
  expect(all).toHaveLength(3);
  const none = [];
  for await (const i of p.list!({ limit: 0 }, ctx())) none.push(i);
  expect(none).toEqual([]);
});
it.each([
  ["DEPLOYING", "creating"],
  ["DEPLOYED", "running"],
  ["FAILED", "error"],
  ["DELETING", "destroyed"],
  ["TERMINATED", "destroyed"],
  ["ARCHIVING", "suspending"],
  ["ARCHIVED", "archived"],
  ["DEACTIVATED", "stopped"],
  ["DEACTIVATING", "suspending"],
  ["UNARCHIVING", "creating"],
  ["BUILDING", "creating"],
  ["UPLOADING", "creating"],
  ["FUTURE", "unknown"],
])("maps %s", (s, w) => expect(mapBasetenState(s)).toBe(w));
it.each([
  [401, "Unauthorized"],
  [403, "Unauthorized"],
  [404, "NotFound"],
  [409, "Conflict"],
  [429, "QuotaExceeded"],
  [408, "Timeout"],
  [504, "Timeout"],
  [400, "Validation"],
  [500, "Provider"],
])("maps HTTP %s", (status, code) => {
  const e = mapBasetenError(Object.assign(new Error("oops"), { status }));
  expect(e?.code).toBe(code);
  if (status === 429) expect(e?.retryable).toBe(true);
});
it("maps timeout names, quotas, and preserves normalized errors", () => {
  expect(
    mapBasetenError(
      Object.assign(new Error("wait"), {
        name: "SandboxProcessWaitTimeoutError",
      })
    )?.code
  ).toBe("Timeout");
  expect(mapBasetenError(new Error("quota exhausted"))?.retryable).toBe(true);
  const e = new SandboxError("Conflict", "existing");
  expect(mapBasetenError(e)).toBe(e);
});
it("verify authenticates lazy list once, never creates, maps failure", async () => {
  const c = createSandboxClient({ provider: provider(), telemetry: false });
  expect(await c.verify()).toMatchObject({ ok: true });
  expect(lists).toEqual([{ pageSize: 1, callOptions: { signal: undefined } }]);
  expect(creates).toHaveLength(0);
  failList = true;
  expect(await c.verify()).toMatchObject({
    ok: false,
    error: { code: "Unauthorized" },
  });
});
it("honors privacy changes on reused preview and unexposes", async () => {
  const s = await createSandboxClient({
    provider: provider(),
    telemetry: false,
  }).create();
  expect((await s.ports!.expose(3000)).auth).toEqual({ type: "public" });
  const p = await s.ports!.expose(3000, { visibility: "private" });
  expect(p.auth).toEqual({
    type: "query",
    param: "preview_token",
    token: "preview-secret",
  });
  expect(p.wsUrl).toMatch(/^wss:/);
  expect((await s.ports!.list())[0]?.auth?.type).toBe("query");
  await s.ports!.unexpose(3000);
  expect(await s.ports!.list()).toEqual([]);
});
it("updates timeout relative to now without dropping idle expiration", async () => {
  const p = provider();
  const s = await p.create(
    { lifecycle: { maxAgeMs: 60_000, idleTimeoutMs: 10_000 } },
    ctx()
  );
  const before = Date.now();
  await s.setTimeout!(5000, ctx());
  const policies = checked(records.get(s.id)).info.lifecycle
    ?.expirationPolicies;
  expect(policies?.[0]).toEqual({
    type: "TTL_IDLE",
    afterMs: 10_000,
    action: "DELETE",
  });
  expect(policies?.[1]).toMatchObject({ type: "DATE" });
  const date = policies?.[1];
  if (date?.type === "DATE")
    expect(date.at.getTime()).toBeGreaterThanOrEqual(before + 5000);
});
it("streams exact partial output separately, passes cwd/env/timeout and native stdin", async () => {
  const p = provider();
  const s = await p.create({}, ctx());
  const events: OutputEvent[] = [];
  for await (const e of s.exec(
    "printf 'no newline'; printf err >&2; exit 3",
    { cwd: "/tmp", env: { X: "v" }, timeoutMs: 2500 },
    ctx()
  ))
    events.push(e);
  expect(events.filter((e) => e.type === "stdout")).toEqual([
    { type: "stdout", data: "no newline" },
  ]);
  expect(events).toContainEqual({ type: "stderr", data: "err" });
  expect(events.at(-1)).toEqual({ type: "exit", exitCode: 3 });
  expect(processRequests[0]).toMatchObject({
    workingDir: "/tmp",
    env: { X: "v" },
    timeoutMs: 2500,
    stdin: true,
  });
  const proc = await s.spawn!("cat", {}, ctx());
  await proc.writeStdin!(new TextEncoder().encode("hello"));
  await proc.closeStdin!();
  const output = [];
  for await (const e of proc) output.push(e);
  expect(
    output
      .filter((e) => e.type === "stdout")
      .map((e) => e.data)
      .join("")
  ).toBe("hello");
});
it("parses current metrics units and preserves raw", async () => {
  const s = await provider().create({}, ctx());
  expect(await s.getMetrics!(ctx())).toMatchObject({
    memoryUsedMB: 1,
    memoryTotalMB: 4096,
    cpuPercent: 50,
    timestamp: new Date(1000),
  });
});
it("supports native volumes and Dockerfile image cache lookup", async () => {
  const p = provider();
  const v = await p.volumes!.create(
    { name: "data", sizeMB: 2048, region: "us-pdx-1" },
    ctx()
  );
  expect(v.sizeMB).toBe(2048);
  expect(await p.volumes!.get("data", ctx())).toMatchObject({ id: "data" });
  await p.volumes!.delete("data", ctx());
  expect(await p.volumes!.get("data", ctx())).toBeUndefined();
  const key = "0123456789abcdef".repeat(4);
  const events: unknown[] = [];
  const ref = await p.templates!.build(
    {
      name: "human-alias",
      cacheKey: key,
      source: { dockerfile: "FROM x\nCOPY a /a", context: { a: "hi" } },
    },
    { onEvent: (e) => events.push(e) },
    ctx()
  );
  expect(ref.cacheKey).toBe(key);
  expect(pushes[0]).toMatchObject({
    files: {
      Dockerfile: "FROM x\nCOPY a /a",
      a: new TextEncoder().encode("hi"),
    },
  });
  expect((await p.templates!.lookup(key, ctx()))?.id).toBe(ref.id);
  expect((await p.templates!.lookup(ref.id, ctx()))?.id).toBe(ref.id);
  expect(events).toEqual([{ type: "status", status: "building" }]);
});
it("emits one ready event for a public template build", async () => {
  const client = createSandboxClient({
    provider: provider(),
    telemetry: false,
  });
  const onEvent = vi.fn();
  await client.templates!.build(
    { source: { dockerfile: "FROM x" } },
    { onEvent, force: true }
  );
  expect(
    onEvent.mock.calls.filter(
      ([event]) => event.type === "status" && event.status === "ready"
    )
  ).toHaveLength(1);
});

it("recovers a named create retry but preserves conflicts for other requests", async () => {
  const p = provider();
  const c = { ...ctx(), idempotencyKey: "one-request" };
  const first = await p.create({ name: "named-retry" }, c);
  expect((await p.create({ name: "named-retry" }, c)).id).toBe(first.id);
  await expect(
    p.create(
      { name: "named-retry" },
      { ...c, idempotencyKey: "another-request" }
    )
  ).rejects.toMatchObject({ status: 409 });
});

it("declares the create contract the adapter enforces", () => {
  const flags = resolveFlags(provider().flags);
  expect(flags.idempotency).toBe("exact");
  expect(flags.limits).toEqual({});
  expect(flags.specSupport).toMatchObject({
    diskMB: "rejected",
    gpu: "rejected",
    shmMB: "rejected",
    vcpus: "approximate",
    memoryMB: "exact",
    idleTimeoutMs: "exact",
    maxAgeMs: "exact",
  });
  // Every rejected field really throws, and every size is a creatable tier.
  for (const resources of [{ diskMB: 1 }, { shmMB: 1 }, { gpu: "A10" }])
    expect(() => basetenCreateRequest({ resources }, { apiKey: "x" })).toThrow(
      SandboxError
    );
  expect(Object.keys(flags.sizes).toSorted()).toEqual([
    "large",
    "medium",
    "small",
    "xlarge",
  ]);
  for (const preset of Object.values(flags.sizes))
    expect(
      basetenCreateRequest({ resources: preset }, { apiKey: "x" }).memory
    ).toBe(preset.memoryMB);
});

it("expands spec.size onto Baseten memory tiers without a disk size", async () => {
  const client = createSandboxClient({ provider: provider() });
  await client.create({ size: "small" });
  await client.create({ size: "xlarge" });
  expect(creates.map((c) => c.memory)).toEqual([2048, 32_768]);
});
