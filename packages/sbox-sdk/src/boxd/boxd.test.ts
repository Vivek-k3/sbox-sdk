import type {
  Boxd,
  Disk,
  ExecStream,
  ExecParams,
  ExecBytesResult,
  ExecResult,
  FsEntry,
  Machine,
  MachineCreateParams,
  MachineStatus,
  Proxy,
  Snapshot,
  StreamExecParams,
} from "@boxd-sh/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AsyncQueue } from "../adapter/index.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  DriverPty,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import type { MemoryRaw } from "../memory/index.js";
import {
  boxd,
  boxdCreateParams,
  boxdEgress,
  mapBoxdError,
  mapBoxdStatus,
} from "./index.js";

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of iter) {
    out.push(x);
  }
  return out;
}

const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const backend = memory();
type Mem = DriverHandle<MemoryRaw>;
const machines = new Map<string, { data: Machine; mem: Mem }>();
const snapshots = new Map<
  string,
  { data: Snapshot; files: Map<string, Uint8Array>; dirs: Set<string> }
>();
const disks = new Map<string, Disk>();
const streams = new Set<MiniStream>();
const calls: { method: string; args: unknown }[] = [];
let seq = 0;
let initialStatus: MachineStatus = "running";
let createGate: Promise<void> | undefined;
let listError: Error | undefined;
let snapshotGate: Promise<void> | undefined;
const record = (method: string, args: unknown) => calls.push({ method, args });
function get(id: string) {
  const m =
    machines.get(id) ?? [...machines.values()].find((x) => x.data.name === id);
  if (!m) {
    throw Object.assign(new Error("missing machine"), { grpcCode: 5 });
  }
  return m;
}
function machine(id: string, p: MachineCreateParams): Machine {
  const spec = p.spec && ("resolve" in p.spec ? p.spec.resolve() : p.spec);
  return {
    id,
    name: p.name ?? id,
    status: initialStatus,
    labels: p.labels ?? spec?.labels ?? {},
    imageRef: p.image ?? "ubuntu:24.04",
    createdAt: new Date(),
    region: p.region ?? "fra",
    resources: {
      vcpu: p.config?.vcpu ?? 2,
      memoryBytes: 8 * 1024 ** 3,
      diskBytes: 100 * 1024 ** 3,
    },
    access: {
      sshPort: 2222,
      domain: "example.test",
      url: `https://${p.name ?? id}.example.test`,
      desktopUrl: "",
      customDomains: [],
    },
    restartPolicy: null,
    org: null,
    shared: false,
    networking: { networks: [], isolated: false },
    egressAllow: spec?.egress ?? [],
    idle: { suspendAfter: 0, hibernateAfter: 0, destroyAfter: 0 },
    botProtection: true,
    botProtectionMode: "sleep_only",
    idleIgnoreOutbound: false,
    ssh: true,
    os: "linux",
    rdp: null,
    deleteAt: null,
    deleteAfterCron: null,
    source: null,
    hibernatedAt: null,
    lastConnectedAt: null,
    bootTimeMs: 0,
    pausedAutomations: 0,
    spec: spec ?? null,
    createdSpec: spec ?? null,
    createdBy: null,
    createdByName: null,
    requirements: [],
    packages: [],
  };
}

/** Public SDK shape, excluding its private implementation fields. */
class ByteQueue extends AsyncQueue<Uint8Array> {
  [Symbol.asyncIterator]() {
    return this.iterator();
  }
}

class MiniStream implements Pick<
  ExecStream,
  "write" | "end" | "resize" | "wait" | "close" | "exitCode"
> {
  stdout = new ByteQueue();
  stderr = new ByteQueue();
  exitCode: number | undefined;
  source?: DriverExec;
  pty?: DriverPty;
  closed = false;
  readonly completion: Promise<number>;
  private resolve!: (code: number) => void;
  constructor(id: string, params: StreamExecParams) {
    record("streamExec", params);
    const mem = get(id).mem;
    streams.add(this);
    this.completion = new Promise((resolve) => {
      this.resolve = resolve;
    });
    void (async () => {
      try {
        if (params.tty) {
          this.pty = await mem.createPty!(
            {
              cmd: params.command.toString(),
              cwd: params.cwd,
              env: params.env,
              cols: params.cols,
              rows: params.rows,
            },
            ctx()
          );
          if (this.closed) {
            await this.pty.kill();
            return;
          }
          const reader = (async () => {
            for await (const b of this.pty!.output) {
              this.stdout.push(b);
            }
          })();
          const code = await this.pty.wait();
          await reader;
          this.finish(code);
        } else {
          this.source = mem.exec(
            params.command.toString(),
            { cwd: params.cwd, env: params.env },
            ctx()
          );
          if (this.closed) {
            await this.source.kill();
            return;
          }
          for await (const e of this.source) {
            if (e.type === "exit") {
              this.exitCode = e.exitCode;
            } else {
              this[e.type].push(new TextEncoder().encode(e.data));
            }
          }
          this.finish(this.exitCode ?? -1);
        }
      } catch (err) {
        this.stdout.fail(err);
        this.stderr.fail(err);
        this.finish(-1);
      }
    })();
  }
  finish(code: number) {
    this.exitCode = code;
    this.stdout.close();
    this.stderr.close();
    this.resolve(code);
    streams.delete(this);
  }
  write(data: string | Uint8Array) {
    const b = typeof data === "string" ? new TextEncoder().encode(data) : data;
    if (this.pty) {
      void this.pty.write(b);
    } else {
      void this.source?.writeStdin?.(b);
    }
  }
  end() {
    void this.source?.closeStdin?.();
  }
  resize(cols: number, rows: number) {
    record("resize", { cols, rows });
    void this.pty?.resize(cols, rows);
  }
  wait() {
    return this.completion;
  }
  close() {
    this.closed = true;
    record("cancel", {});
    void this.source?.kill();
    void this.pty?.kill();
    this.finish(137);
  }
  [Symbol.asyncIterator]() {
    return this.stdout.iterator();
  }
}

function entry(path: string, type: "dir" | "file", bytes = 0): FsEntry {
  return {
    name: path.split("/").pop() ?? "",
    nameBytes: new Uint8Array(),
    path,
    pathBytes: new TextEncoder().encode(path),
    type: type === "dir" ? "directory" : "file",
    targetType: type === "dir" ? "directory" : "file",
    isDir: type === "dir",
    isFile: type === "file",
    isSymlink: false,
    size: bytes,
    mode: 420,
    mtime: new Date(),
    uid: 0,
    gid: 0,
    symlinkTarget: null,
    symlinkTargetBytes: null,
  };
}
const proxies = new Map<string, Proxy[]>();
const fakeFiles = {
  async upload(
    id: string,
    path: string,
    source: Parameters<Boxd["machines"]["files"]["upload"]>[2]
  ) {
    expect(source).toBeInstanceOf(Uint8Array);
    if (!(source instanceof Uint8Array)) {
      throw new Error("expected binary native upload");
    }
    await get(id).mem.writeFile(path, source, ctx());
    return source.length;
  },
  async download(id: string, path: string) {
    return get(id).mem.readFile(path, ctx());
  },
  async mkdir(id: string, path: string) {
    await get(id).mem.mkdir!(path, false, ctx());
  },
  async rename(id: string, a: string, b: string) {
    await get(id).mem.rename!(a, b, ctx());
  },
} satisfies Pick<
  Boxd["machines"]["files"],
  "upload" | "download" | "mkdir" | "rename"
>;
const fakeFs = {
  async list(id: string, path: Parameters<Boxd["machines"]["fs"]["list"]>[1]) {
    const p = typeof path === "string" ? path : new TextDecoder().decode(path);
    const list = await get(id).mem.listDir!(p, ctx());
    return list.map((e) => entry(e.path, e.type === "dir" ? "dir" : "file"));
  },
  async stat(id: string, path: Parameters<Boxd["machines"]["fs"]["stat"]>[1]) {
    const p = typeof path === "string" ? path : new TextDecoder().decode(path);
    const s = await get(id).mem.stat!(p, ctx());
    return entry(p, s.type === "dir" ? "dir" : "file", s.size);
  },
  async mkdir(
    id: string,
    path: Parameters<Boxd["machines"]["fs"]["mkdir"]>[1]
  ) {
    await get(id).mem.mkdir!(path.toString(), true, ctx());
  },
  async remove(
    id: string,
    path: Parameters<Boxd["machines"]["fs"]["remove"]>[1],
    o?: Parameters<Boxd["machines"]["fs"]["remove"]>[2]
  ) {
    await get(id).mem.remove!(path.toString(), o?.recursive ?? false, ctx());
  },
} satisfies Pick<Boxd["machines"]["fs"], "list" | "stat" | "mkdir" | "remove">;

function fakeExec(
  id: string,
  p: ExecParams & { encoding: "buffer" }
): Promise<ExecBytesResult>;
function fakeExec(id: string, p: ExecParams): Promise<ExecResult>;
async function fakeExec(
  id: string,
  p: ExecParams
): Promise<ExecResult | ExecBytesResult> {
  record("exec", p);
  let stdout = "";
  let stderr = "";
  let exitCode = -1;
  for await (const event of get(id).mem.exec(
    p.command.toString(),
    { cwd: p.cwd, env: p.env, timeoutMs: p.timeout },
    ctx()
  )) {
    if (event.type === "exit") {
      exitCode = event.exitCode;
    } else if (event.type === "stdout") {
      stdout += event.data;
    } else {
      stderr += event.data;
    }
  }
  return p.encoding === "buffer"
    ? {
        stdout: new TextEncoder().encode(stdout),
        stderr: new TextEncoder().encode(stderr),
        exitCode,
        success: exitCode === 0,
      }
    : { stdout, stderr, exitCode, success: exitCode === 0 };
}

const fakeMachines = {
  exec: fakeExec,
  async create(p: MachineCreateParams) {
    record("create", p);
    await createGate;
    if ([...machines.values()].some((m) => m.data.name === p.name)) {
      throw Object.assign(new Error("already exists"), { grpcCode: 6 });
    }
    const id = `m-${++seq}`;
    const data = machine(id, p);
    const spec = p.spec && ("resolve" in p.spec ? p.spec.resolve() : p.spec);
    const mem = await backend.create(
      { metadata: data.labels, env: p.env ?? spec?.env },
      ctx()
    );
    if (p.fromSnapshot) {
      const snap =
        snapshots.get(p.fromSnapshot) ??
        [...snapshots.values()].find((s) => s.data.name === p.fromSnapshot);
      if (!snap) {
        throw new Error("snapshot missing");
      }
      mem.raw.files = new Map(snap.files);
      mem.raw.dirs = new Set(snap.dirs);
    }
    machines.set(id, { data, mem });
    return data;
  },
  async get(id: string) {
    record("get", id);
    return get(id).data;
  },
  async list(p?: Parameters<Boxd["machines"]["list"]>[0]) {
    record("list", p);
    if (listError instanceof Error) {
      throw Object.assign(new Error(listError.message), listError);
    }
    return Object.assign(
      [...machines.values()].map((m) => m.data),
      { elsewhere: [], unavailable: [] }
    );
  },
  async delete(id: string) {
    record("delete", id);
    await get(id).mem.destroy(ctx());
    machines.delete(id);
  },
  async fork(id: string) {
    record("fork", id);
    const parent = get(id);
    const data = machine(`m-${++seq}`, {});
    const mem = await backend.create({}, ctx());
    mem.raw.files = new Map(parent.mem.raw.files);
    mem.raw.dirs = new Set(parent.mem.raw.dirs);
    machines.set(data.id, { data, mem });
    return data;
  },
  async pause(id: string) {
    get(id).data.status = "suspended";
    return { suspendUs: 1 };
  },
  async resume(id: string) {
    get(id).data.status = "running";
    return { resumeUs: 1 };
  },
  async wake(id: string) {
    get(id).data.status = "running";
  },
  async start(id: string) {
    get(id).data.status = "running";
  },
  async stop(id: string) {
    get(id).data.status = "stopped";
  },
  async setDeleteAfter(id: string, sec: number) {
    record("setDeleteAfter", { id, sec });
    return new Date();
  },
  async setEgressAllow(id: string, entries: string[]) {
    record("setEgressAllow", { id, entries });
    get(id).data.egressAllow = entries;
    return entries;
  },
  async setBotProtection(
    id: string,
    mode: Parameters<Boxd["machines"]["setBotProtection"]>[1]
  ) {
    record("setBotProtection", mode);
  },
} satisfies Pick<
  Boxd["machines"],
  | "exec"
  | "create"
  | "get"
  | "list"
  | "delete"
  | "fork"
  | "pause"
  | "resume"
  | "wake"
  | "start"
  | "stop"
  | "setDeleteAfter"
  | "setEgressAllow"
  | "setBotProtection"
>;
const fakeProxies = {
  async list(id: string) {
    return proxies.get(id) ?? [];
  },
  async create(
    id: string,
    name: string,
    port: number,
    opts?: { auth?: "on" | "off" | "inherit" }
  ) {
    const m = get(id).data;
    const authSetting = opts?.auth ?? "inherit";
    const auth = authSetting === "on";
    const authSource = authSetting === "inherit" ? "org" : "proxy";
    proxies.set(id, [
      ...(proxies.get(id) ?? []),
      {
        name,
        port,
        machineId: id,
        machineName: m.name,
        domain: m.access.domain,
        portMode: "locked",
        isDefault: false,
        auth,
        authSetting,
        authSource,
        authPreflight: false,
      },
    ]);
    return { name, port, auth, authSetting, authSource };
  },
  async delete(id: string, name: string) {
    proxies.set(
      id,
      (proxies.get(id) ?? []).filter((p) => p.name !== name)
    );
  },
} satisfies Pick<Boxd["machines"]["proxies"], "list" | "create" | "delete">;
const fakeSnapshots = {
  async create(id: string, name: string) {
    record("snapshot", { id, name });
    const m = get(id);
    const previous = [...snapshots.values()].find(
      (s) => s.data.name === name
    )?.data;
    const version = (previous?.version ?? 0) + 1;
    const snap: Snapshot = {
      id: previous?.id ?? `s-${++seq}`,
      name,
      version,
      status: "ready",
      sizeBytes: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      vcpu: 2,
      memoryBytes: 8 * 1024 ** 3,
      useCount: 0,
      storage: "local",
      archived: false,
      region: "fra",
      os: "linux",
    };
    snapshots.set(snap.id, {
      data: snap,
      files: new Map(m.mem.raw.files),
      dirs: new Set(m.mem.raw.dirs),
    });
    await snapshotGate;
    return {
      id: snap.id,
      name,
      version,
      status: "ready" as const,
      staged: false,
      pausedAutomations: 0,
    };
  },
  async get(id: string) {
    const s = snapshots.get(id);
    if (!s) {
      throw Object.assign(new Error("missing snapshot"), { grpcCode: 5 });
    }
    return s.data;
  },
  async list() {
    return Object.assign(
      [...snapshots.values()].map((s) => s.data),
      { elsewhere: [], unavailable: [] }
    );
  },
  async delete(id: string) {
    snapshots.delete(id);
  },
} satisfies Pick<Boxd["snapshots"], "create" | "get" | "list" | "delete">;
const fakeDisks = {
  async create(name: string, size: string | number) {
    const d: Disk = {
      id: `d-${++seq}`,
      name,
      sizeBytes: Number(size),
      status: "ready",
      attachments: [],
      createdAt: new Date(),
      region: "fra",
    };
    disks.set(d.id, d);
    return d;
  },
  async list() {
    return Object.assign([...disks.values()], {
      elsewhere: [],
      unavailable: [],
    });
  },
  async delete(id: string) {
    disks.delete(id);
  },
} satisfies Pick<Boxd["disks"], "create" | "list" | "delete">;
vi.mock("@boxd-sh/sdk", () => ({
  Boxd: class {
    constructor(options: unknown) {
      record("client", options);
    }
    machines = {
      ...fakeMachines,
      files: fakeFiles,
      fs: fakeFs,
      proxies: fakeProxies,
      streamExec: (id: string, p: StreamExecParams) => new MiniStream(id, p),
    };
    snapshots = fakeSnapshots;
    disks = fakeDisks;
    close() {
      record("close", {});
    }
  },
}));

beforeEach(() => {
  calls.length = 0;
  machines.clear();
  snapshots.clear();
  disks.clear();
  proxies.clear();
  initialStatus = "running";
  createGate = undefined;
  listError = undefined;
  snapshotGate = undefined;
});

describe("boxd offline SDK contract", () => {
  it("preserves an existing named snapshot when its late new version is cancelled", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const original = await h.snapshot!({ name: "important" }, ctx());
    const controller = new AbortController();
    let release: () => void = () => {};
    snapshotGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = h.snapshot!(
      { name: "important" },
      { ...ctx(), signal: controller.signal }
    );
    await vi.waitFor(() =>
      expect(calls.filter((c) => c.method === "snapshot")).toHaveLength(2)
    );
    controller.abort();
    await expect(save).rejects.toMatchObject({ code: "Timeout" });
    release();
    await h.destroy(ctx());
    await p.dispose!();
    expect(snapshots.get(original.id)?.data.version).toBe(2);
  });
  it("waits for the newly captured version rather than the previous ready version", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const original = await h.snapshot!({ name: "important" }, ctx());
    const controller = new AbortController();
    const getSnapshot = vi
      .spyOn(fakeSnapshots, "get")
      .mockImplementation(async () => {
        const previous = snapshots.get(original.id)?.data;
        if (!previous) {
          throw new Error("missing snapshot");
        }
        return { ...previous, version: 1 };
      });
    try {
      let settled = false;
      const save = Promise.resolve(
        h.snapshot!(
          { name: "important" },
          { ...ctx(), signal: controller.signal }
        )
      );
      void save.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      await vi.waitFor(() =>
        expect(calls.filter((c) => c.method === "snapshot")).toHaveLength(2)
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      controller.abort();
      await expect(save).rejects.toMatchObject({ code: "Timeout" });
      expect(snapshots.has(original.id)).toBe(true);
    } finally {
      controller.abort();
      getSnapshot.mockRestore();
      await h.destroy(ctx());
      await p.dispose!();
    }
  });

  it.each(["deleting", "destroying"])(
    "does not reuse a forward-compatible %s status during retry",
    async (status) => {
      const p = boxd();
      const c = { ...ctx(), idempotencyKey: "deletion-test" };
      const h = await p.create({ name: "deleting-name" }, c);
      Object.defineProperty(get(h.id).data, "status", { value: status });
      await expect(
        p.create({ name: "deleting-name" }, { ...c, attempt: 2 })
      ).rejects.toMatchObject({ code: "Conflict" });
      await expect(
        p.getOrCreate!({ name: "deleting-name" }, ctx())
      ).rejects.toMatchObject({ code: "Conflict" });
      await p.dispose!();
    }
  );
  it("removes late snapshots and the temporary machine when template capture is cancelled", async () => {
    const p = boxd();
    const controller = new AbortController();
    let release: () => void = () => {};
    snapshotGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const build = p.templates!.build(
      {
        cacheKey: "b".repeat(64),
        name: "cancel",
        source: { image: "ubuntu:24.04" },
      },
      { onEvent: () => {}, signal: controller.signal },
      ctx()
    );
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "snapshot")).toBe(true)
    );
    controller.abort();
    await expect(build).rejects.toMatchObject({ code: "Timeout" });
    release();
    await p.dispose!();
    expect(machines.size).toBe(0);
    expect(snapshots.size).toBe(0);
  });

  it("returns promptly when create is cancelled and deletes a late machine response", async () => {
    const p = boxd();
    let release: () => void = () => {};
    createGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const creation = p.create({}, { ...ctx(), signal: controller.signal });
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "create")).toBe(true)
    );
    controller.abort();
    await expect(creation).rejects.toMatchObject({ code: "Timeout" });
    release();
    await p.dispose!();
    expect(machines.size).toBe(0);
    expect(calls.filter((c) => c.method === "delete")).toHaveLength(1);
  });
  it("removes abort listeners after natural exit and cancellation", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const callCtx = { ...ctx(), signal: controller.signal };
    await collect(h.exec("echo done", {}, callCtx));
    const exec = h.exec("sleep 30", {}, callCtx);
    controller.abort();
    await expect(collect(exec)).rejects.toMatchObject({ code: "Timeout" });
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
    await p.dispose!();
  });
  it("cleans temporary machines when a template readiness command fails", async () => {
    const p = boxd();
    await expect(
      p.templates!.build(
        {
          cacheKey: "a".repeat(64),
          name: "failed",
          source: { image: "ubuntu:24.04" },
          readyCmd: "exit 7",
        },
        { onEvent: () => {} },
        ctx()
      )
    ).rejects.toMatchObject({ code: "Validation" });
    expect(machines.size).toBe(0);
    expect(snapshots.size).toBe(0);
    await p.dispose!();
  });

  it("passes live:true conformance through the typed SDK fake and MiniShell", async () => {
    const report = await runConformance(boxd({ apiKey: "fake" }), {
      live: true,
      template: { source: { image: "ubuntu:24.04" } },
    });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(35);
    expect(streams.size).toBe(0);
    expect(machines.size).toBe(0);
    console.log(`boxd offline conformance: ${report.checks.length} passed`);
  }, 30_000);
  it("maps a rich default-image spec with labels, sizes, lifecycle, egress, secrets, mounts and ports", () => {
    const p = boxdCreateParams(
      {
        name: "workspace",
        metadata: { team: "eng" },
        env: { X: "1" },
        resources: { vcpus: 3, memoryMB: 10_000, diskMB: 102_400 },
        region: "nyc",
        lifecycle: {
          idleTimeoutMs: 1501,
          maxAgeMs: 10_001,
          onIdle: "destroy",
          autoResume: true,
        },
        network: { mode: "allow-list", domains: ["example.com"] },
        secrets: [
          { name: "TOKEN", value: "secret", envVar: "API_TOKEN" },
          { name: "STORED" },
        ],
        volumes: [{ id: "d1", mountPath: "/data", readOnly: true }],
        ports: [3000],
      },
      { org: "acme" }
    );
    expect(p).toEqual({
      name: "workspace",
      org: "acme",
      region: "nyc",
      deleteAfter: 11,
      config: {
        autoDestroyTimeout: 2,
        volumes: [{ diskId: "d1", mountPath: "/data", readOnly: true }],
        proxies: [{ name: "sbox-3000", port: 3000 }],
      },
      spec: {
        version: 1,
        size: "4x16",
        labels: { team: "eng" },
        env: { X: "1", API_TOKEN: "secret" },
        secrets: ["STORED"],
        egress: ["example.com"],
      },
    });
  });
  it("sends typed image and snapshot shapes without conflicting fields", () => {
    expect(
      boxdCreateParams({ template: "debian:bookworm", env: { X: "y" } }, {})
    ).toMatchObject({ image: "debian:bookworm", env: { X: "y" } });
    expect(
      boxdCreateParams(
        {
          templateRef: { id: "snap", provider: "boxd", raw: {} },
          metadata: { x: "y" },
        },
        {}
      )
    ).toMatchObject({ fromSnapshot: "snap", spec: { labels: { x: "y" } } });
  });
  it.each([
    { resources: { shmMB: 1024 } },
    { resources: { gpu: "A10" } },
    { resources: { vcpus: 9 } },
    { resources: { diskMB: 102_401 } },
    { lifecycle: { autoResume: false } },
    { lifecycle: { onIdle: "stop" as const, idleTimeoutMs: 1000 } },
    { lifecycle: { onIdle: "pause" as const } },
    { fromSnapshot: "s", resources: { vcpus: 1 } },
    { fromSnapshot: "s", volumes: [{ id: "d", mountPath: "/data" }] },
    { fromSnapshot: "s", template: "image" },
    { previewVisibility: "private" as const },
    { template: "image", network: { mode: "block-all" as const } },
    { secrets: [{ name: "S", mode: "egress" as const }] },
    { secrets: [{ name: "S", envVar: "OTHER" }] },
  ])("rejects unsupported spec without creating: %j", async (spec) => {
    const p = boxd();
    await expect(p.create(spec, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
    expect(calls.some((c) => c.method === "create")).toBe(false);
    await p.dispose!();
  });
  it.each([
    "pending",
    "starting",
    "running",
    "suspended",
    "hibernated",
    "stopped",
    "failed",
    "destroyed",
    "migrating",
    "future",
  ])("maps live state %s", async (status) => {
    const expected: Record<string, string> = {
      pending: "creating",
      starting: "creating",
      running: "running",
      suspended: "paused",
      hibernated: "paused",
      stopped: "stopped",
      failed: "error",
      destroyed: "destroyed",
      migrating: "running",
      future: "unknown",
    };
    expect(mapBoxdStatus(status)).toBe(expected[status]);
  });
  it.each([
    [16, "Unauthorized"],
    [7, "Unauthorized"],
    [5, "NotFound"],
    [6, "Conflict"],
    [10, "Conflict"],
    [8, "QuotaExceeded"],
    [4, "Timeout"],
    [1, "Timeout"],
    [3, "Validation"],
    [14, "Provider"],
  ])("normalizes gRPC %s", (grpcCode, code) => {
    const err = mapBoxdError(Object.assign(new Error("failure"), { grpcCode }));
    expect(err?.code).toBe(code);
    if (grpcCode === 8) {
      expect(err?.retryable).toBe(true);
    }
  });
  it("verifies without create and normalizes a failed credential", async () => {
    const p = boxd();
    await p.verify!(ctx());
    expect(calls.filter((c) => c.method === "create")).toHaveLength(0);
    listError = Object.assign(new Error("bad key"), { grpcCode: 16 });
    await expect(p.verify!(ctx())).rejects.toMatchObject({
      code: "Unauthorized",
    });
    await p.dispose!();
  });
  it("filters the complete list by metadata, state and limit", async () => {
    const p = boxd();
    for (let i = 0; i < 5; i++) {
      const h = await p.create(
        { metadata: { group: i % 2 ? "a" : "b" } },
        ctx()
      );
      get(h.id).data.status = i === 4 ? "stopped" : "running";
    }
    const result = [];
    for await (const m of p.list!(
      { metadata: { group: "b" }, state: "running", limit: 1 },
      ctx()
    )) {
      result.push(m);
    }
    expect(result).toHaveLength(1);
    expect(result[0]?.metadata.group).toBe("b");
    expect(await collect(p.list!({ limit: 0 }, ctx()))).toEqual([]);
    await p.dispose!();
  });
  it("getOrCreate finds an ordinary exact-name create and retries do not reuse destroyed machines", async () => {
    const p = boxd();
    const a = await p.create({ name: "ordinary" }, ctx());
    const b = await p.getOrCreate!({ name: "ordinary" }, ctx());
    expect(b.id).toBe(a.id);
    expect(calls.filter((c) => c.method === "create")).toHaveLength(1);
    get(a.id).data.status = "destroyed";
    await expect(
      p.getOrCreate!({ name: "ordinary" }, ctx())
    ).rejects.toMatchObject({ code: "Conflict" });
    await p.dispose!();
  });
  it("never adopts another machine's name on a plain create, but does on a retry", async () => {
    const p = boxd();
    const a = await p.create({ name: "taken" }, ctx());
    const c = { ...ctx(), idempotencyKey: "fresh-key" };
    await expect(p.create({ name: "taken" }, c)).rejects.toMatchObject({
      grpcCode: 6,
    });
    expect(machines.size).toBe(1);
    // attempt 2 follows a retryable failure, so the machine can be ours.
    const retried = await p.create({ name: "taken" }, { ...c, attempt: 2 });
    expect(retried.id).toBe(a.id);
    expect(machines.size).toBe(1);
    await p.dispose!();
  });
  it("reuses a deterministic name on idempotent retries", async () => {
    const p = boxd();
    const c = { ...ctx(), idempotencyKey: "request-one" };
    const a = await p.create({}, c);
    const b = await p.create({}, c);
    expect(a.id).toBe(b.id);
    expect(a.name).toMatch(/^sbox-[a-f0-9]{24}$/);
    await p.dispose!();
  });
  it("cancels before creation without loading a client", async () => {
    const p = boxd();
    const ac = new AbortController();
    ac.abort();
    await expect(
      p.create({}, { ...ctx(), signal: ac.signal })
    ).rejects.toMatchObject({ code: "Timeout" });
    expect(calls).toHaveLength(0);
    await p.dispose!();
  });
  it("cleans up a pending machine when startup is cancelled", async () => {
    const p = boxd();
    initialStatus = "pending";
    const ac = new AbortController();
    const pending = p.create({}, { ...ctx(), signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: "Timeout" });
    expect(machines.size).toBe(0);
    await p.dispose!();
  });
  it("cancels running execs, tolerates unread results, and closes channels", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const ac = new AbortController();
    const exec = h.exec("sleep 30", {}, { ...ctx(), signal: ac.signal });
    ac.abort();
    await expect(collect(exec)).rejects.toMatchObject({ code: "Timeout" });
    h.exec("sleep 30", { timeoutMs: 10 }, ctx());
    await new Promise((r) => setTimeout(r, 30));
    await p.dispose!();
    expect(streams.size).toBe(0);
    expect(calls.some((c) => c.method === "close")).toBe(true);
  });
  it("closes active commands on dispose", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const exec = h.exec("sleep 30", {}, ctx());
    await p.dispose!();
    await expect(collect(exec)).rejects.toMatchObject({ code: "Timeout" });
    expect(streams.size).toBe(0);
  });
  it("uses native public proxies, refuses private previews and sets deletion timers", async () => {
    const p = boxd();
    const h = await p.create({}, ctx());
    const preview = await h.exposePort!(3000, {}, ctx());
    expect(preview.auth).toEqual({ type: "public" });
    expect(preview.url).toContain("sbox-3000.");
    expect(
      calls.some((c) => c.method === "setBotProtection" && c.args === "off")
    ).toBe(true);
    await expect(
      h.exposePort!(3000, { private: true }, ctx())
    ).rejects.toMatchObject({ code: "Validation" });
    await h.setTimeout!(1501, ctx());
    expect(calls.find((c) => c.method === "setDeleteAfter")?.args).toEqual({
      id: h.id,
      sec: 2,
    });
    await p.dispose!();
  });
  it("rejects egress controls that boxd cannot honor", () => {
    expect(boxdEgress({ mode: "allow-all" })).toEqual([]);
    expect(boxdEgress({ mode: "block-all" })).toEqual(["none"]);
    expect(() =>
      boxdEgress({ mode: "allow-list", cidrs: ["10.0.0.0/8"] })
    ).toThrow();
    expect(() =>
      boxdEgress({ mode: "allow-all", deny: { domains: ["bad.test"] } })
    ).toThrow();
    expect(() => boxdEgress({ mode: "allow-list", domains: [] })).toThrow();
  });
  it("builds a cached template, emits progress only, and deletes its temporary machine", async () => {
    const client = createSandboxClient({ provider: boxd(), telemetry: false });
    const events: string[] = [];
    const ref = await client.templates.build(
      {
        name: "ubuntu",
        source: { image: "ubuntu:24.04" },
        readyCmd: "echo ready",
      },
      {
        onEvent: (e) => {
          if (e.type === "status") {
            events.push(e.status);
          }
        },
      }
    );
    expect(events.filter((e) => e === "ready")).toHaveLength(1);
    expect(machines.size).toBe(0);
    expect((await client.templates.get("ubuntu"))?.id).toBe(ref.id);
    expect((await client.templates.get(ref.cacheKey!))?.id).toBe(ref.id);
    const s = await client.create({ template: ref });
    expect(s.id).toBeTruthy();
    await s.destroy();
    await client.dispose();
  });
  it("creates and looks up native volumes", async () => {
    const client = createSandboxClient({ provider: boxd(), telemetry: false });
    const v = await client.volumes.create({ name: "data", sizeMB: 10 });
    expect(v.sizeMB).toBe(10);
    expect((await client.volumes.get("data"))?.id).toBe(v.id);
    await client.volumes.delete(v);
    expect(await client.volumes.get(v.id)).toBeUndefined();
    await client.dispose();
  });
});
