/** disk-shaped fake using the memory driver's MiniShell and filesystem. No network. */
import type {
  ArchilOptions,
  CreateSandboxRequest,
  Sandbox,
  SandboxResponse,
  SandboxProcess,
  SandboxProcessStartOptions,
  SandboxProcessResult,
  SandboxProcessOutput,
  SandboxProcessConnectOptions,
  SandboxNetwork,
  SandboxTimeoutOptions,
  SandboxForkOptions,
  CreateSandboxPortTokenOptions,
  SandboxPortToken,
  SandboxFileSource,
  SandboxFileWriter,
  BuildImageRequest,
  Image,
  ListSandboxesOptions,
  ListDisksOptions,
  CreateDiskRequest,
} from "disk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AsyncQueue, SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  DriverPty,
  OutputEvent,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  archil,
  mapArchilError,
  mapArchilStatus,
  toArchilNetwork,
  toArchilRequest,
} from "./index.js";

const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const backend = memory();
const enc = new TextEncoder();
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node
  .split(".")
  .map(Number);
const supportsDiskSdk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 19);
const state = {
  boxes: new Map<string, FakeSandbox>(),
  requests: [] as CreateSandboxRequest[],
  options: [] as ArchilOptions[],
  clients: [] as FakeArchil[],
  reservedNames: new Set<string>(),
  runs: [] as { cmd: string; options?: SandboxProcessStartOptions }[],
  diskLists: [] as (ListDisksOptions | undefined)[],
  images: new Map<string, Image>(),
  disks: new Map<string, FakeDisk>(),
  deleted: [] as string[],
  pageSize: 2,
  pages: 0,
  seq: 0,
};
class FakeError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "FakeError";
    this.status = status;
    this.code = code;
  }
}
class FakeProcess implements Pick<
  SandboxProcess,
  | "id"
  | "output"
  | "status"
  | "stdout"
  | "stderr"
  | "sendInput"
  | "closeStdin"
  | "resize"
  | "kill"
  | "disconnect"
  | "wait"
> {
  readonly driver: DriverExec | DriverPty;
  readonly output: AsyncIterable<SandboxProcessOutput>;
  readonly id: string;
  status: SandboxProcess["status"] = "running";
  stdout = "";
  stderr = "";
  readonly result: Promise<SandboxProcessResult>;
  private readonly queue = new AsyncQueue<SandboxProcessOutput>();
  constructor(driver: DriverExec | DriverPty, id: string) {
    this.driver = driver;
    this.id = id;
    this.output = { [Symbol.asyncIterator]: () => this.queue.iterator() };
    this.result = this.consume();
  }
  private async consume(): Promise<SandboxProcessResult> {
    let offset = 0;
    try {
      let code = 0;
      if ("output" in this.driver) {
        for await (const data of this.driver.output) {
          this.queue.push({ data, offset, stream: "stdout" });
          offset += data.length;
          this.stdout += new TextDecoder().decode(data);
        }
        code = await this.driver.wait();
      } else {
        for await (const event of this.driver) {
          if (event.type === "exit") code = event.exitCode;
          else {
            const data = enc.encode(event.data);
            this.queue.push({ data, offset, stream: event.type });
            offset += data.length;
            this[event.type] += event.data;
          }
        }
      }
      this.status = "completed";
      this.queue.close();
      return {
        status: "completed",
        exitCode: code,
        stdout: this.stdout,
        stderr: this.stderr,
      };
    } catch (error) {
      this.queue.fail(error);
      throw error;
    }
  }
  async sendInput(data: Parameters<SandboxProcess["sendInput"]>[0]) {
    const bytes = typeof data === "string" ? enc.encode(data) : data;
    await ("output" in this.driver
      ? this.driver.write(bytes)
      : this.driver.writeStdin?.(bytes));
  }
  async closeStdin() {
    if (!("output" in this.driver)) await this.driver.closeStdin?.();
  }
  async resize(size: Parameters<SandboxProcess["resize"]>[0]) {
    if ("output" in this.driver) await this.driver.resize(size.cols, size.rows);
  }
  async kill() {
    await this.driver.kill();
  }
  async disconnect() {
    /* Fake transport has no socket. */
  }
  wait(): ReturnType<SandboxProcess["wait"]> {
    return this.result;
  }
}
class FakeSandbox {
  parentId?: string;
  region = "aws-us-east-1";
  readonly data: SandboxResponse;
  readonly mem: DriverHandle;
  readonly processes = new Map<string, FakeProcess>();
  readonly tokenStore = new Map<string, SandboxPortToken>();
  readonly publicPorts = new Map<number, string>();
  network: SandboxNetwork = {};
  readonly files;
  constructor(data: SandboxResponse, mem: DriverHandle) {
    this.data = data;
    this.mem = mem;
    this.files = {
      uploadFile: async (source: SandboxFileSource, path: string) => {
        let bytes: Uint8Array;
        if (source instanceof Uint8Array) bytes = source;
        else if (source instanceof ArrayBuffer) bytes = new Uint8Array(source);
        else if (source instanceof Blob)
          bytes = new Uint8Array(await source.arrayBuffer());
        else {
          const parts: Uint8Array[] = [];
          if (source instanceof ReadableStream) {
            const reader = source.getReader();
            for (;;) {
              const r = await reader.read();
              if (r.done) break;
              parts.push(r.value);
            }
          } else {
            for await (const p of source) parts.push(p);
          }
          bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let offset = 0;
          for (const p of parts) {
            bytes.set(p, offset);
            offset += p.length;
          }
        }
        await mem.writeFile(path, bytes, ctx());
      },
      downloadFile: async (path: string, write: SandboxFileWriter) => {
        try {
          const bytes = await mem.readFile(path, ctx());
          for (let offset = 0; offset < bytes.length; offset += 65_536)
            await write(bytes.subarray(offset, offset + 65_536));
        } catch (e) {
          if (e instanceof SandboxError && e.code === "NotFound")
            throw new FakeError("No such file or directory", 404);
          throw e;
        }
      },
    } satisfies Pick<Sandbox["files"], "uploadFile" | "downloadFile">;
  }
  get id() {
    return this.data.id;
  }
  get name() {
    return this.data.name;
  }
  get labels() {
    return this.data.labels;
  }
  get status() {
    return this.data.status;
  }
  get createdAt() {
    return this.data.createdAt;
  }
  get endpoints() {
    return this.data.endpoints;
  }
  toJSON(): ReturnType<Sandbox["toJSON"]> {
    return this.data;
  }
  async refresh() {
    if (!state.boxes.has(this.id)) throw new FakeError("missing", 404);
    return this;
  }
  async stop() {
    this.data.status = "stopped";
    await this.mem.stop!(ctx());
    return this;
  }
  async pause() {
    this.data.status = "paused";
    await this.mem.pause!(ctx());
    return this;
  }
  async resume() {
    this.data.status = "running";
    await this.mem.resume!(ctx());
    return this;
  }
  async start() {
    return this.resume();
  }
  async delete() {
    if (!["stopped", "failed", "exited"].includes(this.status))
      throw new FakeError("stop first", 409);
    if ([...state.boxes.values()].some((s) => s.parentId === this.id))
      throw new FakeError("child forks remain", 409);
    state.deleted.push(this.id);
    state.boxes.delete(this.id);
    await this.mem.destroy(ctx());
  }
  async run(cmd: string, options?: SandboxProcessStartOptions) {
    state.runs.push({ cmd, options });
    const terminal = options?.terminal;
    const driver: DriverExec | DriverPty = terminal
      ? await this.mem.createPty!(
          {
            cmd,
            cwd: options?.cwd,
            env: options?.env,
            ...(typeof terminal === "object" ? terminal : {}),
          },
          ctx()
        )
      : this.mem.exec(
          cmd,
          {
            cwd: options?.cwd,
            env: options?.env,
            timeoutMs: options?.timeoutSeconds
              ? options.timeoutSeconds * 1000
              : undefined,
          },
          ctx()
        );
    const id = "id" in driver ? driver.id : await driver.pid;
    const p = new FakeProcess(driver, id);
    this.processes.set(p.id, p);
    return p;
  }
  async attach(id: string, _opts?: SandboxProcessConnectOptions) {
    const p = this.processes.get(id);
    if (!p) throw new FakeError("process missing", 404);
    return p;
  }
  async setTimeout(timeout: number | SandboxTimeoutOptions) {
    this.data.maxTtlSeconds =
      typeof timeout === "number"
        ? timeout
        : (timeout.timeoutSeconds ?? this.data.maxTtlSeconds);
    return this;
  }
  async fork(opts?: SandboxForkOptions) {
    const [mem] = await this.mem.fork!(1, ctx());
    if (!mem) throw new Error("no fork");
    const child = register(mem, {
      ...this.data,
      id: `fork-${++state.seq}`,
      name: opts?.name ?? `fork-${state.seq}`,
      labels: opts?.labels ?? this.labels,
    });
    child.parentId = this.id;
    return child;
  }
  async exposePort(port: number) {
    const host = `${port}-${this.id}.archil.test`;
    this.publicPorts.set(port, host);
    return host;
  }
  async unexposePort(port: number) {
    this.publicPorts.delete(port);
  }
  async listPorts(): ReturnType<Sandbox["listPorts"]> {
    return [...this.publicPorts].map(([port, hostname]) => ({
      port,
      hostname,
    }));
  }
  async createPortToken(
    port: number,
    opts?: CreateSandboxPortTokenOptions
  ): ReturnType<Sandbox["createPortToken"]> {
    expect(opts?.ttl).toBeTruthy();
    const access = {
      id: `token-${++state.seq}`,
      port,
      token: "secret",
      hostname: `${port}-${this.id}.archil.test`,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    };
    this.tokenStore.set(access.id, access);
    return access;
  }
  async listPortTokens(): ReturnType<Sandbox["listPortTokens"]> {
    return [...this.tokenStore.values()];
  }
  async getPortToken(id: string): ReturnType<Sandbox["getPortToken"]> {
    const t = this.tokenStore.get(id);
    if (!t) throw new FakeError("expired", 404);
    return t;
  }
  async deletePortToken(token: Parameters<Sandbox["deletePortToken"]>[0]) {
    this.tokenStore.delete(typeof token === "string" ? token : token.id);
  }
  async updateNetwork(
    network: SandboxNetwork
  ): ReturnType<Sandbox["updateNetwork"]> {
    this.network = network;
    return network;
  }
}
function register(mem: DriverHandle, data: SandboxResponse) {
  const s = new FakeSandbox(data, mem);
  state.boxes.set(s.id, s);
  return s;
}
async function create(
  request: CreateSandboxRequest = {},
  region = "aws-us-east-1"
) {
  state.requests.push(request);
  const reservation = `${region}:${request.name}`;
  if (
    request.name &&
    (state.reservedNames.has(reservation) ||
      [...state.boxes.values()].some(
        (s) =>
          s.name === request.name &&
          s.region === region &&
          s.status !== "deleted"
      ))
  )
    throw new FakeError("duplicate", 409);
  if (request.name) state.reservedNames.add(reservation);
  try {
    const mem = await backend.create(
      { env: request.env, metadata: request.labels },
      ctx()
    );
    const id = `sandbox-${++state.seq}`;
    const s = register(mem, {
      id,
      name: request.name ?? id,
      labels: request.labels ?? {},
      status: "running",
      vcpuCount: request.vcpuCount ?? 1,
      memSizeMiB: request.memSizeMiB ?? 2048,
      baseImage: request.baseImage ?? "",
      imageDigest: "",
      maxTtlSeconds: request.maxTtlSeconds ?? 86_400,
      idleTtlSeconds: request.idleTtlSeconds ?? 0,
      onTimeout: request.onTimeout ?? "pause",
      maxConcurrentExecs: 10,
      mounts: [],
      createdAt: new Date(),
      lastActiveAt: new Date(),
    });
    s.region = region;
    if (request.network) s.network = request.network;
    for (const port of request.ports ?? []) await s.exposePort(port);
    return s;
  } finally {
    state.reservedNames.delete(reservation);
  }
}
class FakeDisk {
  readonly id: string;
  readonly name: string;
  readonly region: string;
  readonly createdAt = new Date().toISOString();
  constructor(id: string, name: string, region: string) {
    this.id = id;
    this.name = name;
    this.region = region;
  }
  async delete() {
    state.disks.delete(this.id);
  }
}
class FakeArchil {
  readonly options: ArchilOptions;
  readonly sandboxes = {
    create: (request: CreateSandboxRequest) =>
      create(request, this.options.region),
    get: async (id: string) => {
      const s = state.boxes.get(id);
      if (!s) throw new FakeError("missing", 404);
      return s;
    },
    list: async (opts?: ListSandboxesOptions) => {
      const all = [...state.boxes.values()];
      const result: FakeSandbox[] = [];
      // The actual SDK owns pagination. Model its fully aggregated return value.
      for (let offset = 0; offset < all.length; offset += state.pageSize) {
        state.pages++;
        result.push(...all.slice(offset, offset + state.pageSize));
      }
      return result.filter(
        (s) =>
          s.region === (this.options.region ?? "aws-us-east-1") &&
          (!opts?.name || s.name === opts.name) &&
          Object.entries(opts?.labels ?? {}).every(
            ([k, v]) => s.labels[k] === v
          )
      );
    },
  };
  readonly disks = {
    listPage: async (opts?: ListDisksOptions) => {
      state.diskLists.push(opts);
      if (this.options.apiKey === "bad")
        throw new FakeError("unauthorized", 401);
      return { disks: [...state.disks.values()] };
    },
    list: async (opts?: ListDisksOptions) =>
      [...state.disks.values()].filter(
        (d) => !opts?.name || d.name === opts.name
      ),
    get: async (id: string) => {
      const d = state.disks.get(id);
      if (!d) throw new FakeError("missing", 404);
      return d;
    },
    create: async (req: CreateDiskRequest) => {
      const d = new FakeDisk(
        `dsk-${++state.seq}`,
        req.name,
        this.options.region ?? "aws-us-east-1"
      );
      state.disks.set(d.id, d);
      return {
        disk: d,
        token: null,
        tokenIdentifier: null,
        authorizedUsers: [],
      };
    },
  };
  readonly images = {
    build: async (request: BuildImageRequest): Promise<Image> => {
      const id = String(state.images.size + 1).padStart(64, "0");
      const image: Image = {
        imageId: id,
        source: request.source ?? "",
        private: !!request.registryAuth,
        status: "ready",
        vcpuCount: request.vcpuCount ?? 1,
        memSizeMiB: request.memSizeMiB ?? 2048,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      state.images.set(id, image);
      return image;
    },
    get: async (id: string): Promise<Image> => {
      const image = state.images.get(id);
      if (!image) throw new FakeError("missing", 404);
      return image;
    },
  };
  constructor(options: ArchilOptions = {}) {
    this.options = options;
    state.options.push(options);
    state.clients.push(this);
  }
}
vi.mock("disk", () => ({ Archil: FakeArchil }));
beforeEach(() => {
  state.boxes.clear();
  state.requests = [];
  state.options = [];
  state.clients = [];
  state.reservedNames.clear();
  vi.restoreAllMocks();
  state.runs = [];
  state.diskLists = [];
  state.images.clear();
  state.disks.clear();
  state.deleted = [];
  state.pages = 0;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function drain(output: AsyncIterable<OutputEvent>) {
  const events: OutputEvent[] = [];
  for await (const event of output) events.push(event);
  return events;
}
function controlledProcess(id = "controlled") {
  const queue = new AsyncQueue<OutputEvent>();
  const finish = () => {
    queue.push({ type: "exit", exitCode: 0 });
    queue.close();
  };
  const kill = vi.fn(async () => {
    finish();
  });
  const native = new FakeProcess(
    {
      pid: Promise.resolve(id),
      kill,
      [Symbol.asyncIterator]: () => queue.iterator(),
    },
    id
  );
  void native.result.catch(() => {});
  return { native, finish, kill, fail: (error: Error) => queue.fail(error) };
}

describe("Archil", () => {
  it("passes offline conformance through MiniShell, including 5 MB binary files", async () => {
    const report = await runConformance(archil({ apiKey: "test" }), {
      live: true,
      template: { source: { image: "node:24-bookworm" } },
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    console.log(JSON.stringify(report));
  }, 45_000);
  it.skipIf(!supportsDiskSdk)(
    "confirms pagination in the installed real disk SDK",
    async () => {
      const actual = await vi.importActual<typeof import("disk")>("disk");
      const wire: ConstructorParameters<typeof actual.Sandbox>[0] = {
        sandbox_id: "sandbox-1",
        name: "one",
        status: "running",
        labels: { team: "ours" },
        vcpu_count: 1,
        mem_size_mib: 2048,
        base_image: "node:24",
        enable_service_ingress: false,
        max_ttl_seconds: 86_400,
        idle_ttl_seconds: 0,
        max_concurrent_execs: 10,
        created_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
      };
      const get = vi
        .fn()
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: { sandboxes: [wire] },
            nextCursor: "page-2",
          },
          response: new Response(),
        })
        .mockResolvedValueOnce({
          data: {
            success: true,
            data: {
              sandboxes: [{ ...wire, sandbox_id: "sandbox-2", name: "two" }],
            },
          },
          response: new Response(),
        });
      const api: ConstructorParameters<typeof actual.Sandboxes>[0] = {
        GET: get,
        POST: vi.fn(),
        PUT: vi.fn(),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
        raw: vi.fn(),
        maxThrottleWait: 0,
      };
      const result = await new actual.Sandboxes(api).list({
        labels: { team: "ours" },
      });
      expect(result.map((item) => item.id)).toEqual(["sandbox-1", "sandbox-2"]);
      expect(get).toHaveBeenNthCalledWith(
        2,
        "/api/sandboxes",
        expect.objectContaining({
          params: {
            query: expect.objectContaining({ cursor: "page-2", limit: 100 }),
          },
        })
      );
    }
  );

  it("preserves private defaults across reconnect and fork and cleans owned forks", async () => {
    const p = archil();
    const h = await p.create(
      { previewVisibility: "private", metadata: { team: "ours" } },
      { ...ctx(), idempotencyKey: "private" }
    );
    expect((await h.getInfo(ctx())).metadata).toEqual({ team: "ours" });
    const connected = await p.connect(h.id, ctx());
    expect((await connected.exposePort!(8080, {}, ctx())).auth?.type).toBe(
      "header"
    );
    const [child] = await h.fork!(1, ctx());
    expect((await child!.exposePort!(8080, {}, ctx())).auth?.type).toBe(
      "header"
    );
    await h.destroy(ctx());
    expect(state.boxes.has(child!.id)).toBe(false);
    expect(state.deleted.slice(-2)).toEqual([child!.id, h.id]);
  });

  it("retains Conflict for unknown child forks rather than deleting them", async () => {
    const p = archil();
    const parent = await p.create({}, ctx());
    const [child] = await parent.fork!(1, ctx());
    const reconnected = await p.connect(parent.id, ctx());
    await expect(reconnected.destroy(ctx())).rejects.toMatchObject({
      status: 409,
    });
    expect(state.boxes.has(child!.id)).toBe(true);
    await parent.destroy(ctx());
    expect(state.boxes.size).toBe(0);
  });

  it("does not reuse an unrelated named sandbox for a different retry key", async () => {
    const p = archil();
    await p.create({ name: "named" }, { ...ctx(), idempotencyKey: "first" });
    await expect(
      p.create({ name: "named" }, { ...ctx(), idempotencyKey: "other" })
    ).rejects.toMatchObject({ status: 409 });
  });

  it("does not convert a native timeout or a missing exit code into success", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    for (const result of [
      { status: "timed_out", stdout: "", stderr: "" },
      { status: "failed", stdout: "", stderr: "" },
      { status: "cancelled", stdout: "", stderr: "" },
    ] satisfies SandboxProcessResult[]) {
      const process = await box.run("true");
      vi.spyOn(process, "wait").mockResolvedValue(result);
      const run = vi.spyOn(box, "run").mockResolvedValue(process);
      const consume = async () => {
        for await (const _event of h.exec("ignored", {}, ctx())) {
          /* drain */
        }
      };
      await expect(consume()).rejects.toMatchObject({
        code: result.status === "timed_out" ? "Timeout" : "Provider",
      });
      run.mockRestore();
    }
  });

  it("merges same-domain credential headers and rejects ambiguous wildcard policies", () => {
    expect(
      toArchilNetwork({
        mode: "allow-all",
        inject: [
          { domains: ["api.test"], headers: { Authorization: "one" } },
          { domains: ["API.TEST"], headers: { X: "two" } },
        ],
      })
    ).toMatchObject({
      egress: {
        allow: [
          {
            target: "api.test",
            transform: { headers: { Authorization: "one", X: "two" } },
          },
        ],
      },
    });
    expect(() =>
      toArchilNetwork({
        mode: "allow-all",
        inject: [
          { domains: ["api.test"], headers: { Authorization: "one" } },
          { domains: ["api.test"], headers: { authorization: "two" } },
        ],
      })
    ).toThrow(/conflicting injection/);
    expect(() =>
      toArchilNetwork({
        mode: "allow-all",
        inject: [{ domains: ["*.test", "api.test"], headers: { X: "one" } }],
      })
    ).toThrow(/first-match/);
  });

  it("maps the full supported spec", async () => {
    const p = archil({ apiKey: "key-test" });
    await p.create(
      {
        template: "python:3.13",
        name: "worker",
        region: "aws-us-west-2",
        env: { A: "1" },
        metadata: { team: "core" },
        resources: { vcpus: 2, memoryMB: 1024 },
        lifecycle: {
          maxAgeMs: 3_600_000,
          idleTimeoutMs: 60_000,
          onIdle: "destroy",
          autoResume: true,
        },
        ports: [3000],
        volumes: [{ id: "dsk-1", mountPath: "/data", readOnly: true }],
        secrets: [{ name: "secret", envVar: "TOKEN", value: "abc" }],
        network: {
          mode: "allow-list",
          domains: ["api.test"],
          cidrs: ["1.2.3.0/24"],
          inject: [
            {
              domains: ["api.test"],
              headers: {
                Authorization: {
                  name: "api",
                  value: "Bearer value",
                  mode: "egress",
                },
              },
            },
          ],
        },
      },
      ctx()
    );
    expect(state.options[0]).toMatchObject({
      apiKey: "key-test",
      region: "aws-us-west-2",
    });
    expect(state.requests[0]).toMatchObject({
      baseImage: "python:3.13",
      name: "worker",
      env: { A: "1", TOKEN: "abc" },
      labels: { team: "core" },
      vcpuCount: 2,
      memSizeMiB: 1024,
      maxTtlSeconds: 3600,
      idleTtlSeconds: 60,
      onTimeout: "delete",
      ports: [3000],
      mounts: [{ disk: "dsk-1", path: "/data", readOnly: true }],
      network: {
        egress: {
          default: "deny",
          allow: [
            {
              target: "api.test",
              transform: { headers: { Authorization: "Bearer value" } },
            },
            "api.test",
            "1.2.3.0/24",
          ],
        },
      },
    });
  });
  it("rejects unsupported fields before creating", async () => {
    for (const spec of [
      { fromSnapshot: "checkpoint" },
      { resources: { shmMB: 1024 } },
      { resources: { diskMB: 1024 } },
      { resources: { gpu: "A10" } },
      { secrets: [{ name: "vault" }] },
      { secrets: [{ name: "x", value: "x", mode: "egress" as const }] },
      { lifecycle: { onIdle: "stop" as const } },
      { lifecycle: { autoResume: false } },
    ])
      await expect(archil().create(spec, ctx())).rejects.toMatchObject({
        code: "NotSupported",
      });
    expect(state.requests).toEqual([]);
    expect(() => toArchilRequest({ resources: { vcpus: 0 } })).toThrow(/vcpus/);
    expect(() =>
      toArchilNetwork({
        mode: "block-all",
        inject: [{ domains: ["x"], headers: { X: "secret" } }],
      })
    ).toThrow(/cannot grant/);
  });
  it("uses live info and maps every SDK status", async () => {
    const statuses: SandboxResponse["status"][] = [
      "pending",
      "running",
      "pausing",
      "paused",
      "stopping",
      "stopped",
      "exited",
      "failed",
      "deleting",
      "deleted",
    ];
    expect(statuses.map(mapArchilStatus)).toEqual([
      "creating",
      "running",
      "suspending",
      "paused",
      "suspending",
      "stopped",
      "stopped",
      "error",
      "suspending",
      "destroyed",
    ]);
    const h = await archil().create({}, ctx());
    const s = state.boxes.get(h.id)!;
    s.data.status = "paused";
    expect((await h.getInfo(ctx())).state).toBe("paused");
    await h.resume!(ctx());
    expect(s.status).toBe("running");
    await h.stop!(ctx());
    await h.resume!(ctx());
    expect(s.status).toBe("running");
  });
  it("filters after SDK pagination and applies limits to matches", async () => {
    const p = archil();
    for (let n = 0; n < 7; n++)
      await p.create({ metadata: { team: n % 2 ? "other" : "ours" } }, ctx());
    const all = [...state.boxes.values()];
    all[0]!.data.status = "paused";
    const result = [];
    for await (const s of p.list!(
      { metadata: { team: "ours" }, state: "running", limit: 2 },
      ctx()
    ))
      result.push(s.id);
    expect(result).toEqual([all[2]!.id, all[4]!.id]);
    expect(state.pages).toBeGreaterThanOrEqual(4);
    const none = [];
    for await (const s of p.list!({ limit: 0 }, ctx())) none.push(s);
    expect(none).toEqual([]);
  });
  it("recovers a deterministic retry after a forced initial miss and native conflict", async () => {
    const p = archil();
    const context = { ...ctx(), idempotencyKey: "retry" };
    const winner = await p.create({}, context);
    const native = state.boxes.get(winner.id)!;
    const api = state.clients[0]!.sandboxes;
    const list = vi
      .spyOn(api, "list")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([native]);
    const attempt = vi.spyOn(api, "create");
    const loser = await p.create({}, context);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(2);
    expect(loser.id).toBe(winner.id);
    expect(winner.name).toMatch(/^sbox-/);
    expect((await p.create({}, context)).id).toBe(winner.id);
  });
  it("stops then actually deletes, tolerating repeated destroy", async () => {
    const h = await archil().create({}, ctx());
    await h.destroy(ctx());
    await h.destroy(ctx());
    expect(state.deleted).toEqual([h.id]);
  });
  it("verifies without creating resources", async () => {
    await archil({ apiKey: "test" }).verify!(ctx());
    expect(state.diskLists).toEqual([{ limit: 1 }]);
    expect(state.requests).toEqual([]);
    expect(state.disks.size).toBe(0);
    await expect(
      archil({ apiKey: "bad" }).verify!(ctx())
    ).rejects.toMatchObject({ status: 401 });
  });
  it("keeps private preview auth honest and revokes tokens", async () => {
    const h = await archil().create(
      { ports: [3000], previewVisibility: "private" },
      ctx()
    );
    expect(state.requests[0]?.ports).toBeUndefined();
    const preview = await h.exposePort!(3000, { private: true }, ctx());
    expect(preview.auth).toEqual({
      type: "header",
      headers: { "X-Archil-Token": "secret" },
    });
    expect(archil().flags.previewBrowserAuth).toBe(false);
    const s = state.boxes.get(h.id)!;
    expect(s.publicPorts.size).toBe(0);
    await h.unexposePort!(3000, ctx());
    expect(s.tokenStore.size).toBe(0);
    s.data.endpoints = [{ port: 3001, hostname: "public.test" }];
    await expect(
      h.exposePort!(3001, { private: true }, ctx())
    ).rejects.toMatchObject({ code: "Conflict" });
  });
  it("passes cwd/env and timeout to SDK, rejects custom user/signals", async () => {
    const h = await archil().create({}, ctx());
    const events: OutputEvent[] = [];
    for await (const event of h.exec(
      "echo out; echo err >&2; exit 7",
      { cwd: "/tmp", env: { A: "b" }, timeoutMs: 1500 },
      ctx()
    ))
      events.push(event);
    expect(events).toContainEqual({ type: "exit", exitCode: 7 });
    expect(events).toContainEqual({ type: "stderr", data: "err\n" });
    expect(state.runs[0]?.options).toMatchObject({
      cwd: "/tmp",
      env: { A: "b" },
      timeoutSeconds: 2,
      collectOutput: false,
    });
    expect(() => h.exec("true", { user: "nobody" }, ctx())).toThrow(
      /per-command user/
    );
  });
  it("supports volume lifecycle and rejects a fixed disk size", async () => {
    const p = archil();
    const d = await p.volumes!.create({ name: "data" }, ctx());
    expect(await p.volumes!.get(d.id, ctx())).toMatchObject({ name: "data" });
    expect(await p.volumes!.get("data", ctx())).toMatchObject({ id: d.id });
    await p.volumes!.delete(d.id, ctx());
    expect(await p.volumes!.get(d.id, ctx())).toBeUndefined();
    await expect(
      p.volumes!.create({ name: "x", sizeMB: 100 }, ctx())
    ).rejects.toMatchObject({ code: "NotSupported" });
  });
  it("prepares OCI images, caches locally, and resolves IDs across provider instances", async () => {
    const p = archil();
    const ref = await p.templates!.build(
      { name: "test", cacheKey: "hash", source: { image: "node:24" } },
      { onEvent: () => {} },
      ctx()
    );
    expect(await p.templates!.lookup("hash", ctx())).toBe(ref);
    expect(await archil().templates!.lookup(ref.id, ctx())).toMatchObject({
      id: ref.id,
    });
    expect(await archil().templates!.lookup("hash", ctx())).toBeUndefined();
    const h = await p.create({ templateRef: ref }, ctx());
    expect(state.requests.at(-1)).toMatchObject({ imageId: ref.id });
    await h.destroy(ctx());
    await expect(
      p.templates!.build(
        { name: "bad", cacheKey: "bad", source: { dockerfile: "FROM node" } },
        { onEvent: () => {} },
        ctx()
      )
    ).rejects.toMatchObject({ code: "NotSupported" });
  });
  it.each([
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [404, "NotFound"],
    [409, "Conflict"],
    [429, "QuotaExceeded"],
    [408, "Timeout"],
    [504, "Timeout"],
    [400, "Validation"],
  ])("maps HTTP %s", (status, code) => {
    expect(mapArchilError(new FakeError("failure", Number(status)))?.code).toBe(
      code
    );
  });
  it("maps quota, timeout, wrapped file errors and leaves unknown errors alone", () => {
    expect(
      mapArchilError(new FakeError("quota exhausted", 402))?.retryable
    ).toBe(true);
    expect(mapArchilError(new Error("timed out"))?.code).toBe("Timeout");
    expect(
      mapArchilError(
        new Error("file transfer", { cause: new FakeError("missing", 404) })
      )?.code
    ).toBe("NotFound");
    expect(mapArchilError(new Error("unclassified"))).toBeUndefined();
  });
  it("maps authentication failures through public verify", async () => {
    const result = await createSandboxClient({
      provider: archil({ apiKey: "bad" }),
      telemetry: false,
    }).verify();
    expect(result).toMatchObject({
      ok: false,
      error: { code: "Unauthorized" },
    });
  });
  it("reuses ordinary native names in the requested region and resumes stopped sandboxes", async () => {
    const client = createSandboxClient({
      provider: archil(),
      telemetry: false,
      retry: { retries: 0 },
    });
    const east = await client.create({ name: "worker" });
    const west = await client.create({
      name: "worker",
      region: "aws-us-west-2",
    });
    const box = state.boxes.get(west.id)!;
    await west.stop();
    const start = vi.spyOn(box, "start");
    const reused = await client.getOrCreate({
      name: "worker",
      region: "aws-us-west-2",
    });
    expect(reused.id).toBe(west.id);
    expect(reused.id).not.toBe(east.id);
    expect(start).toHaveBeenCalledTimes(1);
    expect(state.requests).toHaveLength(2);
  });
  it("recovers getOrCreate name conflicts even with an unrelated retry label", async () => {
    const p = archil();
    const winner = await p.create(
      { name: "worker" },
      { ...ctx(), idempotencyKey: "winner" }
    );
    const box = state.boxes.get(winner.id)!;
    const list = vi
      .spyOn(state.clients[0]!.sandboxes, "list")
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([box]);
    const client = createSandboxClient({
      provider: p,
      telemetry: false,
      retry: { retries: 0 },
    });
    expect(
      (await client.getOrCreate({ name: "worker", idempotencyKey: "loser" })).id
    ).toBe(winner.id);
    expect(list).toHaveBeenCalledTimes(2);
  });
  it.each([false, true])(
    "rejects deleting retry candidates after initial miss=%s",
    async (miss) => {
      const p = archil();
      const context = { ...ctx(), idempotencyKey: "retry" };
      const h = await p.create({ name: "deleting" }, context);
      const box = state.boxes.get(h.id)!;
      box.data.status = "deleting";
      if (miss)
        vi.spyOn(state.clients[0]!.sandboxes, "list").mockResolvedValueOnce([]);
      await expect(
        p.create({ name: "deleting" }, context)
      ).rejects.toMatchObject({ status: 409 });
    }
  );
  it.each(["pending", "running"] satisfies SandboxResponse["status"][])(
    "reuses %s retry candidates",
    async (status) => {
      const p = archil();
      const context = { ...ctx(), idempotencyKey: "retry" };
      const h = await p.create({}, context);
      state.boxes.get(h.id)!.data.status = status;
      expect((await p.create({}, context)).id).toBe(h.id);
      expect(state.requests).toHaveLength(1);
    }
  );
  it("keeps a deleting native name reserved in getOrCreate", async () => {
    const p = archil();
    const h = await p.create({ name: "worker" }, ctx());
    state.boxes.get(h.id)!.data.status = "deleting";
    const client = createSandboxClient({
      provider: p,
      telemetry: false,
      retry: { retries: 0 },
    });
    await expect(client.getOrCreate({ name: "worker" })).rejects.toMatchObject({
      code: "Conflict",
    });
  });
  it("handles startup rejection without an unread pid rejection", async () => {
    const p = archil();
    const h = await p.create({}, ctx());
    const failure = new FakeError("startup failed", 400);
    vi.spyOn(state.boxes.get(h.id)!, "run").mockRejectedValue(failure);
    const errors: unknown[] = [];
    const listener = (error: unknown) => {
      errors.push(error);
    };
    process.on("unhandledRejection", listener);
    try {
      const command = h.exec("ignored", {}, ctx());
      await expect(drain(command)).rejects.toMatchObject({
        code: "Validation",
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(errors).toEqual([]);
      await expect(command.pid).rejects.toBe(failure);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
  it.each(["exec", "spawn"] as const)(
    "aborts %s during native startup and kills the eventual process",
    async (kind) => {
      const h = await archil().create({}, ctx());
      const pending = deferred<FakeProcess>();
      const running = controlledProcess();
      vi.spyOn(state.boxes.get(h.id)!, "run").mockReturnValue(pending.promise);
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const command =
        kind === "exec"
          ? drain(h.exec("ignored", { signal: controller.signal }, ctx()))
          : h.spawn!("ignored", { signal: controller.signal }, ctx());
      // Observe rejection before aborting, including delayed spawn startup.
      const rejected = expect(command).rejects.toMatchObject({
        code: "Timeout",
      });
      controller.abort();
      await rejected;
      pending.resolve(running.native);
      await vi.waitFor(() => expect(running.kill).toHaveBeenCalledTimes(1));
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    }
  );
  it("aborts running public commands and removes their listener", async () => {
    const p = archil();
    const h = await p.create({}, ctx());
    const running = controlledProcess();
    vi.spyOn(state.boxes.get(h.id)!, "run").mockResolvedValue(running.native);
    const client = createSandboxClient({ provider: p, telemetry: false });
    const sandbox = await client.connect(h.id);
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const command = sandbox.commands.run("ignored", {
      signal: controller.signal,
    });
    const rejected = expect(command).rejects.toMatchObject({ code: "Timeout" });
    await vi.waitFor(() =>
      expect(state.boxes.get(h.id)!.run).toHaveBeenCalled()
    );
    controller.abort();
    await rejected;
    expect(running.kill).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
  it.each(["complete", "startup", "output", "kill", "disconnect"] as const)(
    "cleans command listeners on %s, including rejected cleanup",
    async (mode) => {
      const h = await archil().create({}, ctx());
      const running = controlledProcess();
      const failure = new FakeError("failed", 400);
      const run = vi.spyOn(state.boxes.get(h.id)!, "run");
      if (mode === "startup") run.mockRejectedValue(failure);
      else run.mockResolvedValue(running.native);
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const commandProcess = h.exec(
        "ignored",
        { signal: controller.signal },
        ctx()
      );
      const command = drain(commandProcess);
      const result =
        mode === "complete"
          ? expect(command).resolves.toContainEqual({
              type: "exit",
              exitCode: 0,
            })
          : expect(command).rejects.toMatchObject({
              code:
                mode === "kill" || mode === "disconnect"
                  ? "Timeout"
                  : "Validation",
            });
      if (mode === "complete") running.finish();
      if (mode === "output") running.fail(failure);
      if (mode === "kill" || mode === "disconnect") {
        await commandProcess.pid;
        if (mode === "kill") running.kill.mockRejectedValue(failure);
        else vi.spyOn(running.native, "disconnect").mockRejectedValue(failure);
        controller.abort();
        running.finish();
      }
      await result;
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      const calls = running.kill.mock.calls.length;
      controller.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(running.kill).toHaveBeenCalledTimes(calls);
    }
  );
  it("evicts completed native processes and attaches again for kill", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    const running = controlledProcess();
    vi.spyOn(box, "run").mockResolvedValue(running.native);
    const command = h.exec("ignored", {}, ctx());
    const id = await command.pid;
    running.finish();
    await drain(command);
    const attach = vi.spyOn(box, "attach").mockResolvedValue(running.native);
    const disconnect = vi.spyOn(running.native, "disconnect");
    await h.killProcess!(id, undefined, ctx());
    expect(attach).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
  it("does not evict a newer attachment when the older process completes", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    const older = controlledProcess();
    const newer = controlledProcess();
    vi.spyOn(box, "run").mockResolvedValue(older.native);
    const command = h.exec("ignored", {}, ctx());
    const id = await command.pid;
    const attach = vi.spyOn(box, "attach").mockResolvedValue(newer.native);
    const connection = await h.connectProcess!(id, ctx());
    older.finish();
    await drain(command);
    await h.killProcess!(id, undefined, ctx());
    expect(newer.kill).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledTimes(1);
    await drain(connection);
    await h.killProcess!(id, undefined, ctx());
    expect(attach).toHaveBeenCalledTimes(2);
  });
  it("serializes private token rotation and unexpose on the same port", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    await Promise.all([
      h.exposePort!(3000, { private: true }, ctx()),
      h.exposePort!(3000, { private: true }, ctx()),
    ]);
    expect(box.tokenStore.size).toBe(1);
    await Promise.all([
      h.exposePort!(3000, { private: true }, ctx()),
      h.unexposePort!(3000, ctx()),
    ]);
    expect(box.tokenStore.size).toBe(0);
  });
  it("keeps token queues independent per port and usable after failure", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    const blocked = deferred<Awaited<ReturnType<Sandbox["createPortToken"]>>>();
    vi.spyOn(box, "createPortToken").mockImplementationOnce(
      () => blocked.promise
    );
    const first = h.exposePort!(3000, { private: true }, ctx());
    const failed = expect(first).rejects.toMatchObject({ status: 400 });
    await h.exposePort!(4000, { private: true }, ctx());
    expect([...box.tokenStore.values()].map((t) => t.port)).toEqual([4000]);
    blocked.reject(new FakeError("token failed", 400));
    await failed;
    await h.exposePort!(3000, { private: true }, ctx());
    expect(box.tokenStore.size).toBe(2);
  });
  it("keeps template IDs and cache identities ahead of aliases", async () => {
    const p = archil();
    const build = (name: string, cacheKey: string) =>
      p.templates!.build(
        { name, cacheKey, source: { image: "node:24" } },
        { onEvent: () => {} },
        ctx()
      );
    const first = await build("ordinary", "cache-one");
    await build(first.id, "cache-two");
    await build("cache-one", "cache-three");
    expect(await p.templates!.lookup(first.id, ctx())).toMatchObject({
      id: first.id,
    });
    expect(await p.templates!.lookup("cache-one", ctx())).toBe(first);
    expect(await p.templates!.lookup("ordinary", ctx())).toBe(first);
    // An ID from another instance also beats a local alias or cache key.
    const foreign = await archil().templates!.build(
      {
        name: "foreign",
        cacheKey: "foreign-cache",
        source: { image: "alpine" },
      },
      { onEvent: () => {} },
      ctx()
    );
    await build(foreign.id, "cache-four");
    expect(await p.templates!.lookup(foreign.id, ctx())).toMatchObject({
      id: foreign.id,
    });
    await build("fifth", foreign.id);
    expect(await p.templates!.lookup(foreign.id, ctx())).toMatchObject({
      id: foreign.id,
    });
  });
  it("emits a single public template ready event and cached on reuse", async () => {
    const p = archil();
    const client = createSandboxClient({ provider: p, telemetry: false });
    const statuses: string[] = [];
    const spec = { source: { image: "node:24" } };
    await client.templates!.build(spec, {
      onEvent: (event) => {
        if (event.type === "status") statuses.push(event.status);
      },
    });
    expect(statuses).toEqual(["queued", "building", "ready"]);
    const cached: string[] = [];
    // A new client exercises provider lookup instead of the core's in-flight map.
    await createSandboxClient({
      provider: p,
      telemetry: false,
    }).templates!.build(spec, {
      onEvent: (event) => {
        if (event.type === "status") cached.push(event.status);
      },
    });
    expect(cached).toEqual(["cached"]);
  });
  it("normalizes custom abort reasons and keeps completed pid readable", async () => {
    const h = await archil().create({}, ctx());
    const box = state.boxes.get(h.id)!;
    const run = vi.spyOn(box, "run");
    for (const reason of [
      null,
      "cancelled",
      new Error("custom cancellation"),
    ]) {
      const running = controlledProcess();
      run.mockResolvedValue(running.native);
      const controller = new AbortController();
      const command = h.exec("ignored", { signal: controller.signal }, ctx());
      const rejected = expect(drain(command)).rejects.toMatchObject({
        code: "Timeout",
        aborted: true,
      });
      await command.pid;
      controller.abort(reason);
      await rejected;
      await vi.waitFor(() => expect(running.kill).toHaveBeenCalledTimes(1));
    }
    const running = controlledProcess();
    run.mockResolvedValue(running.native);
    const controller = new AbortController();
    const command = h.exec("ignored", { signal: controller.signal }, ctx());
    running.finish();
    await drain(command);
    controller.abort();
    expect(await command.pid).toBe(running.native.id);
    expect(running.kill).not.toHaveBeenCalled();
  });
  it("observes startup failure after an abort without a second rejection", async () => {
    const h = await archil().create({}, ctx());
    const pending = deferred<FakeProcess>();
    vi.spyOn(state.boxes.get(h.id)!, "run").mockReturnValue(pending.promise);
    const controller = new AbortController();
    const command = h.exec("ignored", { signal: controller.signal }, ctx());
    const rejected = expect(drain(command)).rejects.toMatchObject({
      code: "Timeout",
    });
    controller.abort();
    await rejected;
    pending.reject(new Error("startup failed after cancellation"));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
  it("does not retry aborts and classifies rejected requests before message text", () => {
    const abort = new DOMException("The operation was aborted", "AbortError");
    expect(mapArchilError(abort)).toMatchObject({
      aborted: true,
      code: "Timeout",
      retryable: false,
    });
    expect(
      mapArchilError(new FakeError("timeout must be positive", 400))
    ).toMatchObject({ code: "Validation", retryable: false });
    expect(mapArchilError(new FakeError("gateway", 504))).toMatchObject({
      code: "Timeout",
      retryable: true,
    });
  });
  it("declares the create contract the adapter enforces", async () => {
    const client = createSandboxClient({
      provider: archil(),
      telemetry: false,
      retry: { retries: 0 },
    });
    const { flags } = client.capabilities;
    expect(flags.idempotency).toBe("exact");
    expect(flags.specSupport).toMatchObject({
      diskMB: "rejected",
      gpu: "rejected",
      idleTimeoutMs: "approximate",
      maxAgeMs: "approximate",
      memoryMB: "exact",
      shmMB: "rejected",
      vcpus: "exact",
    });
    // The retry label always rides along, so callers get 30 of the 32 labels.
    const metadata = Object.fromEntries(
      Array.from({ length: 31 }, (_, i) => [`k${i}`, "v"])
    );
    await expect(client.create({ metadata })).rejects.toMatchObject({
      code: "Validation",
    });
    await client.create({
      metadata: Object.fromEntries(Object.entries(metadata).slice(0, 30)),
      previewVisibility: "private",
    });
    expect(state.requests).toHaveLength(1);
    expect(Object.keys(state.requests[0]!.labels ?? {})).toHaveLength(32);
  });
  it("expands size presets without a disk size, which Archil rejects", async () => {
    const client = createSandboxClient({
      provider: archil(),
      telemetry: false,
      retry: { retries: 0 },
    });
    await client.create({ size: "medium" });
    await client.create({ size: "xlarge", resources: { memoryMB: 4096 } });
    expect(state.requests[0]).toMatchObject({ vcpuCount: 2, memSizeMiB: 4096 });
    expect(state.requests[1]).toMatchObject({ vcpuCount: 8, memSizeMiB: 4096 });
  });
  it("normalizes allow-list injection domain case before merging headers", () => {
    expect(
      toArchilNetwork({
        mode: "allow-list",
        domains: ["api.test"],
        inject: [
          { domains: ["API.TEST"], headers: { X: "one" } },
          { domains: ["api.test"], headers: { Y: "two" } },
        ],
      }).egress?.allow
    ).toEqual([
      { target: "api.test", transform: { headers: { X: "one", Y: "two" } } },
      "api.test",
    ]);
  });
});
