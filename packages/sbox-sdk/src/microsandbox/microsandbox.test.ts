import type {
  ExecEvent,
  ExecHandle as NativeExecHandle,
  ExecSink,
  FsEntry,
  FsMetadata,
  JobEvent,
  JobInfo,
  Sandbox as NativeSandbox,
  SandboxBuilder,
  SandboxConfigInspection,
  SandboxInfo as NativeInfo,
  SandboxStatus,
  SnapshotBuilder,
} from "microsandbox";
import { beforeEach, expect, it, vi } from "vitest";

import { AsyncQueue } from "../adapter/index.js";
import type {
  CallContext,
  DriverHandle,
  DriverPty,
  ExecOptions,
  OutputEvent,
  ResolvedSandboxSpec,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  mapMicrosandboxError,
  mapMicrosandboxStatus,
  MICROSANDBOX_CAPS,
  MICROSANDBOX_CLOUD_CAPS,
  microsandbox,
  microsandboxCloud,
  sandboxName,
  toNetworkPolicy,
} from "./index.js";

// All execution and filesystem behavior comes from memory's MiniShell. SDK
// inputs and wire observations below are derived from the installed declarations.
const backend = memory();
const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
const enc = new TextEncoder();
const dec = new TextDecoder();
type ExecBuilder = Parameters<
  Parameters<NativeSandbox["execStreamWith"]>[1]
>[0];
const state = {
  sandboxes: new Map<string, FakeSandbox>(),
  snapshots: new Map<string, FakeCheckpoint>(),
  volumes: new Map<string, FakeVolume>(),
  builders: [] as FakeBuilder[],
  execs: [] as FakeExec[],
  contexts: [] as { remote: boolean; options: unknown }[],
  listCalls: [] as FakeList[],
  startupGate: undefined as Promise<void> | undefined,
  connectGate: undefined as Promise<void> | undefined,
  splitOutput: false,
  detached: 0,
  createGate: undefined as Promise<void> | undefined,
  execError: undefined as Error | undefined,
  created: 0,
  cancelled: 0,
  disposed: 0,
  kills: 0,
};

function missing() {
  return Object.assign(new Error("not found"), { code: "sandboxNotFound" });
}

class FakeExecBuilder implements ExecBuilder {
  argv: string[] = [];
  options: ExecOptions = {};
  isTty = false;
  arg(arg: string) {
    this.argv.push(arg);
    return this;
  }
  args(args: string[]) {
    this.argv = args;
    return this;
  }
  cwd(value: string) {
    this.options.cwd = value;
    return this;
  }
  user(value: string) {
    this.options.user = value;
    return this;
  }
  env(key: string, value: string) {
    this.options.env = { ...this.options.env, [key]: value };
    return this;
  }
  envs(value: Record<string, string>) {
    this.options.env = value;
    return this;
  }
  timeoutMilliseconds(value: number) {
    this.options.timeoutMs = value;
    return this;
  }
  stdinNull() {
    return this;
  }
  stdinPipe() {
    return this;
  }
  stdinBytes(value: Buffer) {
    this.options.stdin = value;
    return this;
  }
  tty(value: boolean) {
    this.isTty = value;
    return this;
  }
  rlimit() {
    return this;
  }
  rlimitRange() {
    return this;
  }
}

class FakeExec implements Pick<
  NativeExecHandle,
  | "wait"
  | "kill"
  | "signal"
  | "resize"
  | typeof Symbol.asyncIterator
  | typeof Symbol.asyncDispose
> {
  readonly events = new AsyncQueue<ExecEvent>();
  readonly completion: Promise<{ code: number; success: boolean }>;
  source: ReturnType<DriverHandle["exec"]> | undefined;
  pty: DriverPty | undefined;
  readonly resizes: [number, number][] = [];
  constructor(mem: DriverHandle, config: FakeExecBuilder) {
    state.execs.push(this);
    this.completion = (async () => {
      if (config.isTty) {
        this.pty = await mem.createPty!({ ...config.options }, ctx);
        this.events.push({
          kind: "started",
          pid: Number(this.pty.id.replace(/\D/g, "")) || state.execs.length,
        });
        const output = (async () => {
          for await (const data of this.pty!.output) {
            this.events.push({ kind: "stdout", data });
          }
        })();
        const code = await this.pty.wait();
        await output;
        this.events.push({ kind: "exited", code });
        this.events.close();
        return { code, success: code === 0 };
      }
      const abort = new AbortController();
      const timer =
        config.options.timeoutMs === undefined
          ? undefined
          : setTimeout(() => abort.abort(), config.options.timeoutMs);
      try {
        this.source = mem.exec(
          config.argv[1]!,
          { ...config.options, signal: abort.signal },
          ctx
        );
        this.events.push({ kind: "started", pid: state.execs.length });
        let code = 0;
        for await (const event of this.source) {
          if (event.type === "exit") {
            code = event.exitCode;
          } else {
            const bytes = enc.encode(event.data);
            if (state.splitOutput) {
              for (const byte of bytes) {
                this.events.push({
                  kind: event.type,
                  data: new Uint8Array([byte]),
                });
              }
            } else {
              this.events.push({ kind: event.type, data: bytes });
            }
          }
        }
        if (abort.signal.aborted) {
          throw Object.assign(new Error("execution timed out"), {
            code: "execTimeout",
          });
        }
        this.events.push({ kind: "exited", code });
        this.events.close();
        return { code, success: code === 0 };
      } finally {
        clearTimeout(timer);
      }
    })();
    void this.completion.catch((error: unknown) => this.events.fail(error));
  }
  async takeStdin(): Promise<Pick<ExecSink, "write" | "close">> {
    return {
      write: async (data) => {
        const bytes = typeof data === "string" ? enc.encode(data) : data;
        await (this.pty
          ? this.pty.write(bytes)
          : this.source!.writeStdin!(bytes));
      },
      close: async () => {
        await this.source?.closeStdin?.();
      },
    };
  }
  [Symbol.asyncIterator]() {
    return this.events.iterator();
  }
  wait() {
    return this.completion;
  }
  async kill() {
    state.kills++;
    await this.source?.kill();
    await this.pty?.kill();
  }
  signal() {
    return this.kill();
  }
  async resize(rows: number, cols: number) {
    this.resizes.push([rows, cols]);
    await this.pty?.resize(cols, rows);
  }
  async [Symbol.asyncDispose]() {
    state.disposed++;
    await this.kill();
  }
}

class FakeCheckpoint {
  readonly id = `checkpoint-${state.snapshots.size}`;
  readonly reference = this.id;
  readonly createdAt = new Date().toISOString();
  readonly name: string;
  readonly scope: "disk" | "full";
  readonly source: FakeSandbox;
  readonly memRef: string;
  readonly tags: Record<string, string>;
  constructor(
    name: string,
    scope: "disk" | "full",
    source: FakeSandbox,
    memRef: string,
    tags: Record<string, string>
  ) {
    this.name = name;
    this.scope = scope;
    this.source = source;
    this.memRef = memRef;
    this.tags = tags;
  }
  async labels() {
    return Object.entries(this.tags);
  }
  async destroy() {
    state.snapshots.delete(this.id);
  }
}

class FakeSnapshotBuilder {
  source = "";
  scope: "disk" | "full" = "disk";
  tags: Record<string, string> = {};
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  fromSandbox(...[name]: Parameters<SnapshotBuilder["fromSandbox"]>) {
    this.source = name;
    return this;
  }
  label(...[key, value]: Parameters<SnapshotBuilder["label"]>) {
    this.tags[key] = value;
    return this;
  }
  full() {
    this.scope = "full";
    return this;
  }
  async create() {
    const source = state.sandboxes.get(this.source)!;
    const snap = await source.mem.snapshot!({ name: this.name }, ctx);
    const result = new FakeCheckpoint(
      this.name,
      this.scope,
      source,
      snap.id,
      this.tags
    );
    state.snapshots.set(result.id, result);
    return result;
  }
}

class FakeMount {
  id = "";
  readOnly = false;
  named(value: string) {
    this.id = value;
    return this;
  }
  readonly() {
    this.readOnly = true;
    return this;
  }
}
class FakeNetwork {
  value: ReturnType<typeof toNetworkPolicy> | undefined;
  policy(value: ReturnType<typeof toNetworkPolicy>) {
    this.value = value;
    return this;
  }
}

class FakeBuilder {
  imageValue = "";
  spec: ResolvedSandboxSpec = {};
  ports: {
    guestPort: number;
    hostPort: number;
    hostBind: string;
    protocol: "tcp";
  }[] = [];
  isDetached = false;
  isEphemeral = true;
  networkValue: ReturnType<typeof toNetworkPolicy> | undefined;
  restoreRef: FakeCheckpoint | undefined;
  name: string;
  readonly destination: FakeContext;
  constructor(name: string, destination: FakeContext) {
    this.name = name;
    this.destination = destination;
    state.builders.push(this);
  }
  image(...[value]: Parameters<SandboxBuilder["image"]>) {
    this.imageValue = value;
    return this;
  }
  detached(...[value]: Parameters<SandboxBuilder["detached"]>) {
    this.isDetached = value;
    return this;
  }
  ephemeral(...[value]: Parameters<SandboxBuilder["ephemeral"]>) {
    this.isEphemeral = value;
    return this;
  }
  env(...[key, value]: Parameters<SandboxBuilder["env"]>) {
    this.spec.env = { ...this.spec.env, [key]: value };
    return this;
  }
  envs(...[value]: Parameters<SandboxBuilder["envs"]>) {
    this.spec.env = value;
    return this;
  }
  labels(...[value]: Parameters<SandboxBuilder["labels"]>) {
    this.spec.metadata = value;
    return this;
  }
  cpus(...[value]: Parameters<SandboxBuilder["cpus"]>) {
    this.spec.resources = { ...this.spec.resources, vcpus: value };
    return this;
  }
  memory(...[value]: Parameters<SandboxBuilder["memory"]>) {
    this.spec.resources = { ...this.spec.resources, memoryMB: value };
    return this;
  }
  rootDisk(value: number) {
    this.spec.resources = { ...this.spec.resources, diskMB: value };
    return this;
  }
  maxDurationSeconds(
    ...[value]: Parameters<SandboxBuilder["maxDurationSeconds"]>
  ) {
    this.spec.lifecycle = { ...this.spec.lifecycle, maxAgeMs: value * 1000 };
    return this;
  }
  idleTimeoutSeconds(
    ...[value]: Parameters<SandboxBuilder["idleTimeoutSeconds"]>
  ) {
    this.spec.lifecycle = {
      ...this.spec.lifecycle,
      idleTimeoutMs: value * 1000,
    };
    return this;
  }
  portBind(
    ...[hostBind, hostPort, guestPort]: Parameters<SandboxBuilder["portBind"]>
  ) {
    this.ports.push({ hostBind, hostPort, guestPort, protocol: "tcp" });
    return this;
  }
  network(configure: (b: FakeNetwork) => FakeNetwork) {
    this.networkValue = configure(new FakeNetwork()).value;
    return this;
  }
  volume(path: string, configure: (b: FakeMount) => FakeMount) {
    const mount = configure(new FakeMount());
    this.spec.volumes = [
      ...(this.spec.volumes ?? []),
      { id: mount.id, mountPath: path, readOnly: mount.readOnly },
    ];
    return this;
  }
  async create() {
    if (state.sandboxes.has(this.name)) {
      throw Object.assign(new Error("already exists"), {
        code: "sandboxAlreadyExists",
      });
    }
    await state.createGate;
    const mem = this.restoreRef
      ? await backend.create(
          { ...this.spec, fromSnapshot: this.restoreRef.memRef },
          ctx
        )
      : await backend.create(this.spec, ctx);
    const raw = new FakeSandbox(this.name, mem, this.destination, this);
    state.sandboxes.set(this.name, raw);
    state.created++;
    return raw;
  }
  async connectOrCreate() {
    await state.connectGate;
    const old = state.sandboxes.get(this.name);
    if (old) {
      old.ownsLifecycle = false;
      return old;
    }
    return this.create();
  }
  async createWithProgress() {
    return {
      cancel() {
        state.cancelled++;
      },
      awaitSandbox: () => this.create(),
    };
  }
  async restore() {
    return this.create();
  }
}

class FakeList {
  count = 100;
  after: string | undefined;
  limit(value: number) {
    this.count = value;
    return this;
  }
  cursor(value: string) {
    this.after = value;
    return this;
  }
}

class FakeVolume {
  readonly name: string;
  readonly quota: number | null;
  constructor(name: string, quota: number | null) {
    this.name = name;
    this.quota = quota;
  }
  async info() {
    return {
      name: this.name,
      id: this.name,
      quotaMib: this.quota,
      capacityBytes: null,
      createdAt: null,
    };
  }
  async destroy() {
    state.volumes.delete(this.name);
  }
}

class FakeContext {
  readonly sandboxes = {
    builder: (name: string) => new FakeBuilder(name, this),
    get: async (name: string) => {
      const raw = state.sandboxes.get(name);
      if (!raw) {
        throw missing();
      }
      return raw;
    },
    listWith: async (configure: (b: FakeList) => FakeList) => {
      const options = configure(new FakeList());
      state.listCalls.push(options);
      // Force 2-item pagination, independent of requested maximum.
      const items = [...state.sandboxes.values()].filter(
        (s) => s.context.remote === this.remote
      );
      const offset = Number(options.after ?? 0);
      const count = Math.min(options.count, 2);
      return {
        sandboxes: items.slice(offset, offset + count),
        nextCursor:
          items.length > offset + count ? String(offset + count) : undefined,
      };
    },
    restore: (ref: FakeCheckpoint) => {
      const builder = new FakeBuilder(`restore-${state.created}`, this);
      builder.restoreRef = ref;
      return Object.assign(builder, {
        name: (value: string) => {
          builder.name = value;
          return builder;
        },
      });
    },
  };
  readonly checkpoints = {
    builder: (name: string) => new FakeSnapshotBuilder(name),
    list: async () => [...state.snapshots.values()],
    get: async (id: string) => {
      const result = state.snapshots.get(id);
      if (!result) {
        throw missing();
      }
      return result;
    },
  };
  readonly volumes = {
    builder: (name: string) => {
      let quota: number | null = null;
      const builder = {
        directory: () => builder,
        quota: (value: number) => {
          quota = value;
          return builder;
        },
        create: async () => {
          const result = new FakeVolume(name, quota);
          state.volumes.set(name, result);
          return result;
        },
      };
      return builder;
    },
    get: async (id: string) => {
      const result = state.volumes.get(id);
      if (!result) {
        throw missing();
      }
      return result;
    },
    list: async () => [...state.volumes.values()],
  };
  readonly remote: boolean;
  constructor(remote: boolean, options: unknown) {
    this.remote = remote;
    state.contexts.push({ remote, options });
  }
}

class FakeJob {
  readonly id: string;
  readonly events = new AsyncQueue<JobEvent>();
  exit: number | null = null;
  readonly source: FakeExec;
  readonly command: readonly string[];
  constructor(source: FakeExec, command: readonly string[]) {
    this.source = source;
    this.command = command;
    this.id = `job-${state.execs.indexOf(source)}`;
    void (async () => {
      for await (const event of source) {
        if (event.kind === "stdout" || event.kind === "stderr") {
          this.events.push({
            type: "output",
            value: {
              source: event.kind,
              data: Buffer.from(event.data),
              cursor: "0",
              timestamp: Date.now(),
            },
          });
        } else if (event.kind === "exited") {
          this.exit = event.code;
        }
      }
      this.events.push({ type: "completed", value: await this.inspect() });
      this.events.close();
    })().catch((error: unknown) => this.events.fail(error));
  }
  async inspect(): Promise<JobInfo> {
    return {
      id: this.id,
      runtimeBootId: "boot",
      command: this.command,
      state: this.exit === null ? "running" : "exited",
      tty: false,
      stdinClosed: false,
      pid: 1,
      createdAt: 1,
      startedAt: 1,
      finishedAt: this.exit === null ? null : 2,
      exitCode: this.exit,
      timedOut: false,
      error: null,
      failure: null,
    };
  }
  kill() {
    return this.source.kill();
  }
  signal() {
    return this.kill();
  }
  async eof() {
    await (await this.source.takeStdin()).close();
  }
  async attachWith(
    configure: (b: { replayRecent(bytes: number): unknown }) => unknown
  ) {
    configure({ replayRecent: () => ({}) });
    return {
      [Symbol.asyncIterator]: () => this.events.iterator(),
      detach: async () => {},
      writeStdin: async (bytes: Uint8Array) => {
        expect(bytes.byteLength).toBeLessThanOrEqual(16_384);
        await (await this.source.takeStdin()).write(bytes);
      },
    };
  }
}

class FakeSandbox {
  readonly id: string;
  statusValue: SandboxStatus = "running";
  ownsLifecycle = true;
  readonly jobs = new Map<string, FakeJob>();
  readonly name: string;
  readonly mem: DriverHandle;
  readonly context: FakeContext;
  readonly builder: FakeBuilder;
  constructor(
    name: string,
    mem: DriverHandle,
    context: FakeContext,
    builder: FakeBuilder
  ) {
    this.name = name;
    this.mem = mem;
    this.context = context;
    this.builder = builder;
    this.id = mem.id;
  }
  async info(): Promise<NativeInfo> {
    return {
      id: this.id,
      name: this.name,
      status: this.statusValue,
      createdAt: null,
      updatedAt: null,
      lastFailureMessage: null,
    };
  }
  async config(): Promise<
    Pick<
      SandboxConfigInspection,
      "kind" | "name" | "unavailable" | "redacted"
    > & {
      spec: {
        labels: Record<string, string>;
        network: { ports: FakeBuilder["ports"] };
      };
    }
  > {
    return {
      kind: this.context.remote ? "remote" : "local",
      name: this.name,
      unavailable: [],
      redacted: [],
      spec: {
        labels: this.builder.spec.metadata ?? {},
        network: { ports: this.builder.ports },
      },
    };
  }
  async status() {
    return this.statusValue;
  }
  async detach() {
    state.detached++;
    this.ownsLifecycle = false;
  }
  async destroy() {
    await this.mem.destroy(ctx);
    state.sandboxes.delete(this.name);
  }
  async stop() {
    await this.mem.stop!(ctx);
    this.statusValue = "stopped";
  }
  async pause() {
    await this.mem.pause!(ctx);
    this.statusValue = "paused";
  }
  async resume() {
    await this.mem.resume!(ctx);
    this.statusValue = "running";
  }
  ensureRunning() {
    return this.resume();
  }
  async execStreamWith(
    command: string,
    configure: (b: ExecBuilder) => ExecBuilder
  ) {
    expect(command).toBe("/bin/sh");
    const options = new FakeExecBuilder();
    configure(options);
    await state.startupGate;
    if (state.execError) {
      throw state.execError;
    }
    return new FakeExec(this.mem, options);
  }
  async execDetachedWith(
    command: string,
    configure: (b: ExecBuilder) => ExecBuilder
  ) {
    const source = await this.execStreamWith(command, configure);
    const job = new FakeJob(source, [command]);
    this.jobs.set(job.id, job);
    return job;
  }
  async getJob(id: string) {
    const job = this.jobs.get(id);
    if (!job) {
      throw missing();
    }
    return job;
  }
  async listJobsWith(configure: (b: FakeList) => FakeList) {
    configure(new FakeList());
    return {
      items: await Promise.all([...this.jobs.values()].map((j) => j.inspect())),
      nextCursor: null,
    };
  }
  async metrics(): Promise<
    Pick<
      Awaited<ReturnType<NativeSandbox["metrics"]>>,
      | "cpuPercent"
      | "memoryBytes"
      | "memoryLimitBytes"
      | "upperUsedBytes"
      | "upperFreeBytes"
      | "timestamp"
    >
  > {
    return {
      cpuPercent: 1,
      memoryBytes: 1024 ** 2,
      memoryLimitBytes: 512 * 1024 ** 2,
      upperUsedBytes: null,
      upperFreeBytes: null,
      timestamp: new Date(),
    };
  }
  async fork(name: string) {
    const [mem] = await this.mem.fork!(1, ctx);
    const child = new FakeSandbox(name, mem!, this.context, this.builder);
    state.sandboxes.set(name, child);
    return child;
  }
  async modify(...[options]: Parameters<NativeSandbox["modify"]>) {
    this.builder.ports.push(
      ...(options?.ports ?? []).map((p) => ({
        ...p,
        hostBind: p.hostBind ?? "127.0.0.1",
        protocol: "tcp" as const,
      }))
    );
    if (options?.portsRemove) {
      this.builder.ports = this.builder.ports.filter(
        (p) =>
          !options.portsRemove!.some(
            (removed) => removed.hostPort === p.hostPort
          )
      );
    }
    return { applied: true, conflicts: [], changes: [] };
  }
  fs() {
    const mem = this.mem;
    const read = (path: string) => Promise.resolve(mem.readFile(path, ctx));
    const metadata = async (path: string): Promise<FsMetadata> => {
      const info = await mem.stat!(path, ctx);
      return {
        kind: info.type === "dir" ? "directory" : info.type,
        size: info.size,
        mode: 0o644,
        modified: null,
        created: null,
        readonly: false,
      };
    };
    return {
      read,
      write: (path: string, body: Uint8Array | string) =>
        mem.writeFile(
          path,
          typeof body === "string" ? enc.encode(body) : body,
          ctx
        ),
      list: async (path: string): Promise<FsEntry[]> =>
        (await mem.listDir!(path, ctx)).map((entry) => ({
          path: entry.path,
          kind: entry.type === "dir" ? "directory" : entry.type,
          mode: 0o644,
          size: 0,
          modified: null,
        })),
      stat: metadata,
      exists: async (path: string) => {
        try {
          await metadata(path);
          return true;
        } catch {
          return false;
        }
      },
      mkdir: (path: string) => mem.mkdir!(path, false, ctx),
      remove: (path: string) => mem.remove!(path, false, ctx),
      removeDir: (path: string) => mem.remove!(path, true, ctx),
      rename: (from: string, to: string) => mem.rename!(from, to, ctx),
      readStream: async (path: string) => {
        const bytes = await read(path);
        let offset = 0;
        return {
          recv: async () => {
            if (offset >= bytes.length) {
              return null;
            }
            const chunk = bytes.slice(offset, offset + 32_768);
            offset += chunk.length;
            return chunk;
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
      writeStream: async (path: string) => {
        const chunks: Uint8Array[] = [];
        return {
          write: async (data: Uint8Array) => {
            chunks.push(data);
          },
          close: async () => {
            const bytes = new Uint8Array(
              chunks.reduce((sum, c) => sum + c.length, 0)
            );
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            await mem.writeFile(path, bytes, ctx);
          },
          [Symbol.asyncDispose]: async () => {},
        };
      },
    };
  }
}

vi.mock("microsandbox", () => ({
  LocalContext: class extends FakeContext {
    constructor(options: unknown) {
      super(false, options);
    }
  },
  RemoteContext: class extends FakeContext {
    constructor(options: unknown) {
      super(true, options);
    }
  },
}));

beforeEach(async () => {
  for (const raw of state.sandboxes.values()) {
    await raw.destroy();
  }
  state.sandboxes.clear();
  state.snapshots.clear();
  state.volumes.clear();
  state.builders = [];
  state.execs = [];
  state.contexts = [];
  state.listCalls = [];
  state.startupGate = undefined;
  state.connectGate = undefined;
  state.splitOutput = false;
  state.detached = 0;
  state.createGate = undefined;
  state.execError = undefined;
  state.created = 0;
  state.cancelled = 0;
  state.disposed = 0;
  state.kills = 0;
});

async function collect(source: AsyncIterable<OutputEvent>) {
  const events: OutputEvent[] = [];
  for await (const event of source) {
    events.push(event);
  }
  return events;
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

it("passes full offline live:true conformance with MiniShell", async () => {
  const report = await runConformance(microsandbox(), { live: true });
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  expect(report.checks.length).toBe(37);
}, 30_000);

it("passes the cloud contract offline with the documented stopped-only snapshot restriction", async () => {
  const report = await runConformance(microsandboxCloud({ apiKey: "fake" }), {
    live: true,
    skip: ["snapshots: create returns a ref"],
  });
  expect(report.checks.filter((c) => !c.ok)).toEqual([]);
}, 30_000);

it("keeps both capability maps honest and imports lazy", () => {
  expect(state.contexts).toEqual([]);
  expect(microsandbox().capabilities).toBe(MICROSANDBOX_CAPS);
  expect(microsandboxCloud().capabilities).toBe(MICROSANDBOX_CLOUD_CAPS);
  expect(state.contexts).toEqual([]);
});

it("maps rich specs, native units, ports, labels, volumes and inline env secrets", async () => {
  const provider = microsandbox({
    home: "/custom/state",
    image: "default-image",
  });
  await provider.create(
    {
      template: "ubuntu:24.04",
      metadata: { team: "one" },
      env: { FOO: "bar" },
      resources: { vcpus: 2, memoryMB: 768, diskMB: 4096 },
      lifecycle: {
        maxAgeMs: 60_000,
        idleTimeoutMs: 10_000,
        onIdle: "stop",
        autoResume: false,
      },
      secrets: [{ name: "TOKEN", value: "secret" }],
      volumes: [{ id: "data", mountPath: "/data", readOnly: true }],
      ports: [8080],
      network: {
        mode: "allow-list",
        domains: ["example.com"],
        deny: { cidrs: ["10.0.0.0/8"] },
      },
    },
    { ...ctx, idempotencyKey: "retry-one" }
  );
  const builder = state.builders[0]!;
  expect(builder.name).toBe(
    sandboxName({}, { ...ctx, idempotencyKey: "retry-one" })
  );
  expect(builder.imageValue).toBe("ubuntu:24.04");
  expect(builder.isDetached).toBe(true);
  expect(builder.isEphemeral).toBe(false);
  expect(builder.spec).toMatchObject({
    env: { FOO: "bar", TOKEN: "secret" },
    resources: { vcpus: 2, memoryMB: 768, diskMB: 4096 },
    metadata: { team: "one" },
    lifecycle: { maxAgeMs: 60_000, idleTimeoutMs: 10_000 },
    volumes: [{ id: "data", mountPath: "/data", readOnly: true }],
  });
  expect(builder.ports).toEqual([
    { guestPort: 8080, hostPort: 8080, hostBind: "127.0.0.1", protocol: "tcp" },
  ]);
  expect(builder.networkValue?.defaultEgress).toBe("deny");
  expect(state.contexts[0]).toMatchObject({
    remote: false,
    options: { home: "/custom/state" },
  });
});

it.each<ResolvedSandboxSpec>([
  { region: "moon" },
  { resources: { shmMB: 64 } },
  { resources: { gpu: "A10" } },
  { lifecycle: { onIdle: "pause" } },
  { lifecycle: { autoResume: true } },
  { lifecycle: { idleTimeoutMs: 1250 } },
  { secrets: [{ name: "vault-ref" }] },
  { secrets: [{ name: "egress", value: "x", mode: "egress" }] },
  {
    network: {
      mode: "allow-all",
      inject: [
        { domains: ["example.com"], headers: { Authorization: "secret" } },
      ],
    },
  },
  { fromSnapshot: "s", template: "image" },
  { fromSnapshot: "s", resources: { diskMB: 512 } },
  { previewVisibility: "private" },
])(
  "rejects unsupported spec values before loading a context: %j",
  async (spec) => {
    await expect(microsandbox().create(spec, ctx)).rejects.toMatchObject({
      code: "NotSupported",
    });
    expect(state.contexts).toEqual([]);
  }
);

it("maps every live status and reads metadata afresh", async () => {
  const h = await microsandbox().create({}, ctx);
  const raw = state.sandboxes.get(h.name!)!;
  const expected = {
    created: "creating",
    starting: "creating",
    running: "running",
    draining: "suspending",
    stopped: "stopped",
    paused: "paused",
    crashed: "error",
  } as const;
  for (const status of Object.keys(expected) as SandboxStatus[]) {
    raw.statusValue = status;
    expect((await h.getInfo(ctx)).state).toBe(expected[status]);
    expect(mapMicrosandboxStatus(status)).toBe(expected[status]);
  }
  raw.builder.spec.metadata = { changed: "yes" };
  expect((await h.getInfo(ctx)).metadata).toEqual({ changed: "yes" });
});

it("paginates before applying state, metadata and limit; connects stable IDs across factories", async () => {
  const p = microsandbox();
  for (let i = 0; i < 5; i++) {
    const h = await p.create(
      { name: `item-${i}`, metadata: { team: i % 2 ? "odd" : "even" } },
      ctx
    );
    if (i !== 4) {
      await h.stop!(ctx);
    }
  }
  const result = [];
  for await (const item of p.list!(
    { metadata: { team: "even" }, state: "running", limit: 1 },
    ctx
  )) {
    result.push(item);
  }
  expect(result.map((s) => s.name)).toEqual(["item-4"]);
  expect(state.listCalls.map((c) => c.after)).toEqual([undefined, "2", "4"]);
  const found = await microsandbox().connect(result[0]!.id, ctx);
  expect(found.id).toBe(result[0]!.id);
  const none = [];
  for await (const item of p.list!({ limit: 0 }, ctx)) {
    none.push(item);
  }
  expect(none).toEqual([]);
});

it("verify only lists one item and destroy removes the persisted sandbox", async () => {
  const p = microsandbox();
  await p.verify!(ctx);
  expect(state.created).toBe(0);
  expect(state.listCalls[0]!.count).toBe(1);
  const h = await p.create({}, ctx);
  await h.destroy(ctx);
  await expect(p.connect(h.id, ctx)).rejects.toMatchObject({
    code: "NotFound",
  });
});

it("supports getOrCreate names without duplicating sandboxes", async () => {
  const p = microsandbox();
  const first = await p.getOrCreate!({ name: "same" }, ctx);
  const second = await p.getOrCreate!({ name: "same" }, ctx);
  expect(second.id).toBe(first.id);
  expect(state.created).toBe(1);
});

it("records actual snapshot scope and restores into a new sandbox", async () => {
  const p = microsandbox();
  const h = await p.create({}, ctx);
  await h.writeFile("/tmp/original", enc.encode("hello"), ctx);
  const disk = await h.snapshot!({ mode: "filesystem" }, ctx);
  const full = await h.snapshot!({ mode: "memory", name: "ram" }, ctx);
  expect(disk.includesMemory).toBe(false);
  expect(full.includesMemory).toBe(true);
  expect((await h.listSnapshots!(ctx)).map((s) => s.id)).toEqual([
    disk.id,
    full.id,
  ]);
  const restored = await p.create(
    { fromSnapshot: disk.id, metadata: { copy: "yes" } },
    ctx
  );
  expect(restored.id).not.toBe(h.id);
  expect(dec.decode(await restored.readFile("/tmp/original", ctx))).toBe(
    "hello"
  );
  await h.deleteSnapshot!(full.id, ctx);
  expect(await h.listSnapshots!(ctx)).toHaveLength(1);
});

it("cloud enforces stopped filesystem-only capture and separate contexts", async () => {
  const p = microsandboxCloud({
    apiKey: "fake",
    apiUrl: "https://test.invalid",
  });
  const h = await p.create({}, ctx);
  await expect(h.snapshot!({}, ctx)).rejects.toMatchObject({
    code: "NotSupported",
  });
  await h.stop!(ctx);
  await expect(h.snapshot!({ mode: "memory" }, ctx)).rejects.toMatchObject({
    code: "NotSupported",
  });
  expect((await h.snapshot!({}, ctx)).includesMemory).toBe(false);
  expect(h.pause).toBeUndefined();
  expect(h.exposePort).toBeUndefined();
  expect(state.contexts[0]).toMatchObject({
    remote: true,
    options: { apiKey: "fake", url: "https://test.invalid" },
  });
});

it("exec cancels before startup without calling the SDK", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  c.abort();
  const driver = h.exec("sleep 30", { signal: c.signal }, ctx);
  await expect(collect(driver)).rejects.toMatchObject({ aborted: true });
  expect(state.execs).toHaveLength(0);
});

it("exec cancellation during pending startup rejects immediately and kills the late process", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  let release = () => {};
  state.startupGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = h.exec("sleep 30", { signal: c.signal }, ctx);
  const output = collect(driver);
  c.abort();
  await expect(output).rejects.toMatchObject({ aborted: true });
  release();
  await tick();
  expect(state.disposed).toBe(1);
});

it("exec cancellation after startup kills the process and removes listeners", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  const remove = vi.spyOn(c.signal, "removeEventListener");
  const driver = h.exec("sleep 30", { signal: c.signal }, ctx);
  const output = collect(driver);
  await driver.pid;
  c.abort();
  await expect(output).rejects.toMatchObject({ aborted: true });
  await tick();
  expect(state.kills).toBeGreaterThan(0);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
});

it("pending create cancellation destroys late allocations", async () => {
  const p = microsandbox();
  const c = new AbortController();
  let release = () => {};
  state.createGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = p.create({}, { ...ctx, signal: c.signal });
  await tick();
  c.abort();
  await expect(pending).rejects.toMatchObject({ aborted: true });
  release();
  await tick();
  expect(state.sandboxes.size).toBe(0);
  expect(state.cancelled).toBeGreaterThan(0);
});

it("maps SDK errors even when pid is unread, with no unhandled rejections", async () => {
  const h = await microsandbox().create({}, ctx);
  state.execError = Object.assign(new Error("HTTP 429 quota"), {
    code: "cloudHttp",
  });
  const driver = h.exec("echo x", {}, ctx);
  await expect(collect(driver)).rejects.toThrow("quota");
  await tick();
});

it("validates signals and delivers output", async () => {
  const h = await microsandbox().create({}, ctx);
  const driver = h.exec("echo ok", {}, ctx);
  await expect(driver.kill("SIGBOGUS")).rejects.toMatchObject({
    code: "Validation",
  });
  expect((await collect(driver)).find((e) => e.type === "stdout")).toEqual({
    type: "stdout",
    data: "ok\n",
  });
});

it.each([
  [401, "Unauthorized"],
  [403, "Unauthorized"],
  [404, "NotFound"],
  [409, "Conflict"],
  [429, "QuotaExceeded"],
  [504, "Timeout"],
])("maps HTTP %s to %s", (status, code) => {
  const e = mapMicrosandboxError(
    Object.assign(new Error(`HTTP ${status}`), { code: "cloudHttp" })
  );
  expect(e.code).toBe(code);
  expect(e.retryable).toBe(code === "QuotaExceeded" || code === "Timeout");
});

it("hints npm install when the microsandbox peer is not installed", () => {
  const e = mapMicrosandboxError(
    Object.assign(
      new Error("Cannot find package 'microsandbox' imported from /app/x.mjs"),
      { code: "ERR_MODULE_NOT_FOUND" }
    )
  );
  expect(e.message).toMatch(/ — run: npm install microsandbox$/);
  expect(e.code).toBe("Provider");
});

it("adds no install hint to a provider error that only mentions a missing module", () => {
  const e = mapMicrosandboxError(
    new Error("Cannot find module 'microsandbox' in guest")
  );
  expect(e.message).not.toContain("npm install");
});

it.each([
  ["sandboxNotFound", "NotFound"],
  ["volumeNotFound", "NotFound"],
  ["snapshotNotFound", "NotFound"],
  ["sandboxAlreadyExists", "Conflict"],
  ["execTimeout", "Timeout"],
  ["invalidConfig", "Validation"],
  ["unsupported", "NotSupported"],
])("maps SDK %s to %s", (sdkCode, code) => {
  expect(
    mapMicrosandboxError(
      Object.assign(new Error("SDK failed"), { code: sdkCode })
    ).code
  ).toBe(code);
});

it("public iterator-only exec failure leaves no unread buffered-result rejection", async () => {
  const client = createSandboxClient({
    provider: microsandbox(),
    telemetry: false,
  });
  const sandbox = await client.create();
  state.execError = Object.assign(new Error("not found"), {
    code: "sandboxNotFound",
  });
  await expect(collect(sandbox.commands.run("echo x"))).rejects.toMatchObject({
    code: "NotFound",
  });
  await tick();
});

it("cancels streamed stdin and releases the abort listener while startup is pending", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  const remove = vi.spyOn(c.signal, "removeEventListener");
  let release = () => {};
  state.startupGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const driver = h.exec("sleep 30", {}, { ...ctx, signal: c.signal });
  const output = collect(driver);
  c.abort();
  await expect(output).rejects.toMatchObject({ aborted: true });
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  release();
  await tick();
  expect(state.disposed).toBe(1);
});

it("cancels a blocked stdin reader when a running command is aborted", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  const cancel = vi.fn();
  const driver = h.exec(
    "sleep 30",
    { signal: c.signal, stdin: new ReadableStream<Uint8Array>({ cancel }) },
    ctx
  );
  const output = collect(driver);
  await driver.pid;
  await tick();
  c.abort();
  await expect(output).rejects.toMatchObject({ aborted: true });
  await tick();
  expect(cancel).toHaveBeenCalledOnce();
});

it("kills a retained job returned after spawn cancellation", async () => {
  const h = await microsandbox().create({}, ctx);
  const c = new AbortController();
  let release = () => {};
  state.startupGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = h.spawn!("sleep 30", {}, { ...ctx, signal: c.signal });
  await tick();
  c.abort();
  await expect(pending).rejects.toMatchObject({ aborted: true });
  release();
  await tick();
  expect(state.kills).toBeGreaterThan(0);
});

it("declares exact idempotency: a retried keyed create conflicts instead of duplicating", async () => {
  for (const make of [microsandbox, microsandboxCloud]) {
    const provider = make();
    expect(provider.flags.idempotency).toBe("exact");
    expect(provider.flags.specSupport).toEqual({
      gpu: "rejected",
      shmMB: "rejected",
    });
    expect(provider.flags.sizes).toBeUndefined();
    const keyed = { ...ctx, idempotencyKey: `retry-${provider.name}` };
    const first = await provider.create({}, keyed);
    const retry = await Promise.resolve()
      .then(() => provider.create({}, keyed))
      .catch((e: unknown) => e);
    expect(mapMicrosandboxError(retry).code).toBe("Conflict");
    expect(
      [...state.sandboxes.values()].filter((s) => s.name === first.name)
    ).toHaveLength(1);
  }
});

it("connectProcess skips a replay gap instead of failing or killing the job", async () => {
  const h = await microsandbox().create({}, ctx);
  const raw = h.raw as unknown as FakeSandbox;
  const job = await raw.execDetachedWith("/bin/sh", (b) =>
    b.args(["-c", "sleep 0.05; echo after"])
  );
  job.events.push({ type: "gap", value: { cursor: "1" } });
  const proc = await h.connectProcess!(job.id, ctx);
  const events = await collect(proc);
  expect(events).toContainEqual({ data: "after\n", type: "stdout" });
  expect(events.at(-1)).toEqual({ exitCode: 0, type: "exit" });
  expect(state.kills).toBe(0);
});

it("a broken job attachment detaches without killing the background job", async () => {
  const h = await microsandbox().create({}, ctx);
  const raw = h.raw as unknown as FakeSandbox;
  const job = await raw.execDetachedWith("/bin/sh", (b) =>
    b.args(["-c", "sleep 30"])
  );
  const proc = await h.connectProcess!(job.id, ctx);
  job.events.fail(new Error("attachment transport closed"));
  await expect(collect(proc)).rejects.toThrow("transport closed");
  await tick();
  expect(state.kills).toBe(0);
  await job.kill();
});

it("supports retained-job stdin larger than the SDK attachment frame limit", async () => {
  const client = createSandboxClient({
    provider: microsandbox(),
    telemetry: false,
  });
  const h = await client.create();
  const input = "x".repeat(64 * 1024);
  const process = await h.commands.spawn("cat", { stdin: input });
  expect((await process.wait()).stdout).toBe(input);
});

it("keeps an existing sandbox when a getOrCreate call is already aborted", async () => {
  const provider = microsandbox();
  const first = await provider.getOrCreate!({ name: "keep" }, ctx);
  const c = new AbortController();
  c.abort();
  await expect(
    provider.getOrCreate!({ name: "keep" }, { ...ctx, signal: c.signal })
  ).rejects.toMatchObject({ aborted: true });
  expect((await provider.connect(first.id, ctx)).id).toBe(first.id);
});

it("creates, lists and deletes native named directory volumes", async () => {
  const provider = microsandbox();
  const volume = await provider.volumes!.create(
    { name: "data", sizeMB: 1024 },
    ctx
  );
  expect(volume).toMatchObject({ id: "data", sizeMB: 1024 });
  expect(await provider.volumes!.get("data", ctx)).toMatchObject({
    name: "data",
  });
  const listed = [];
  for await (const info of provider.volumes!.list(ctx)) {
    listed.push(info);
  }
  expect(listed).toHaveLength(1);
  await provider.volumes!.delete(volume.id, ctx);
  expect(await provider.volumes!.get(volume.id, ctx)).toBeUndefined();
});

it("preserves nonrecursive directory removal semantics", async () => {
  const h = await microsandbox().create({}, ctx);
  await h.mkdir!("/tmp/nested/child", true, ctx);
  await h.writeFile("/tmp/nested/child/data", enc.encode("data"), ctx);
  await expect(h.remove!("/tmp/nested", false, ctx)).rejects.toMatchObject({
    code: "Conflict",
  });
  await h.remove!("/tmp/nested", true, ctx);
  await expect(h.stat!("/tmp/nested", ctx)).rejects.toMatchObject({
    code: "NotFound",
  });
});

it("lists exact loopback previews and rejects private exposure", async () => {
  const h = await microsandbox().create({ ports: [3000] }, ctx);
  expect(await h.listPorts!(ctx)).toEqual([
    {
      port: 3000,
      url: "http://127.0.0.1:3000",
      wsUrl: "ws://127.0.0.1:3000",
      auth: { type: "public" },
    },
  ]);
  await expect(
    h.exposePort!(3000, { private: true }, ctx)
  ).rejects.toMatchObject({ code: "NotSupported" });
  await h.unexposePort!(3000, ctx);
  expect(await h.listPorts!(ctx)).toEqual([]);
});

it("never deletes an existing sandbox returned by a cancelled native getOrCreate", async () => {
  const provider = microsandbox();
  const first = await provider.getOrCreate!({ name: "keep-pending" }, ctx);
  let release = () => {};
  state.connectGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const c = new AbortController();
  const pending = provider.getOrCreate!(
    { name: "keep-pending" },
    { ...ctx, signal: c.signal }
  );
  await tick();
  c.abort();
  await expect(pending).rejects.toMatchObject({ aborted: true });
  release();
  await tick();
  expect(state.detached).toBe(1);
  expect((await provider.connect(first.id, ctx)).id).toBe(first.id);
});

it("decodes UTF-8 split across stdout and stderr event boundaries", async () => {
  const client = createSandboxClient({
    provider: microsandbox(),
    telemetry: false,
  });
  const h = await client.create();
  state.splitOutput = true;
  expect(await h.commands.run("echo 'é😀'; echo 'ö' >&2")).toMatchObject({
    stdout: "é😀\n",
    stderr: "ö\n",
    exitCode: 0,
  });
});
