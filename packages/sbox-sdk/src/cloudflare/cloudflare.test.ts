/**
 * Offline tests for the Cloudflare adapter (`@cloudflare/sandbox` 1.0 primary,
 * plus 0.12 backwards-compatibility).
 *
 * The 1.0 fake mirrors `cloudflare:workers` (`DurableObject`,
 * `WorkerEntrypoint`, `WebSocketPair`), `ctx.container` (`start`, `exec`,
 * `getTcpPort`, `setInactivityTimeout`, `interceptAllOutboundHttp`,
 * `interceptOutboundHttps`, `snapshotContainer`, `destroy`, `monitor`,
 * `inspect`), and `@cloudflare/sandbox` 1.0 (`Files`, `DirectoryBackup`,
 * `DirectoryBackupGateway`, `SandboxFileError`, `SandboxBackupError`) over
 * `../memory`'s `MiniShell`, driving the real `Sandbox` & `Outbound` classes
 * from `./worker.js`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { CallContext } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../internal/client.js";
import {
  applyEgress,
  CLOUDFLARE_CAPS,
  CLOUDFLARE_V0_CAPS,
  cloudflare,
  cloudflareV0,
  decodeBackupRef,
  encodeBackupRef,
  evaluateOutboundRequest,
  handlePreviewRequest,
  mapCloudflareError,
  mapCloudflareState,
  toOutboundRules,
} from "./index.js";
import { createV0Driver } from "./v0.js";
import type { V0Module, V0Sandbox } from "./v0.js";

interface FakeState {
  startCalls: { id: string; options: unknown }[];
  inactivityTimeouts: { id: string; ms: number }[];
  intercepts: { id: string; kind: string; addr?: string }[];
  containerSnapshots: { id: string; snapId: string; name?: string }[];
  directoryBackups: { id: string; dir: string; name?: string }[];
  directoryRestores: { id: string; backupId: string }[];
  directoryDeletes: { id: string; backupId: string }[];
  tcpFetchCalls: { id: string; port: number; url: string; method: string }[];
  destroyed: string[];
  ids(): string[];
  reset(): void;
}

const state = vi.hoisted(
  (): FakeState => ({
    containerSnapshots: [],
    destroyed: [],
    directoryBackups: [],
    directoryDeletes: [],
    directoryRestores: [],
    ids: () => [],
    inactivityTimeouts: [],
    intercepts: [],
    reset() {},
    startCalls: [],
    tcpFetchCalls: [],
  })
);

const runtime = vi.hoisted(() => ({
  getVM: undefined as unknown as (id: string) => unknown,
  storageFor: undefined as unknown as (id: string) => Map<string, unknown>,
  makeDOState: undefined as unknown as (id: string) => unknown,
}));

vi.mock("cloudflare:workers", () => {
  class DurableObject {
    protected ctx: unknown;
    protected env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  class WorkerEntrypoint {
    protected ctx: unknown;
    protected env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  }
  return { DurableObject, WorkerEntrypoint };
});

vi.mock("@cloudflare/sandbox", async () => {
  const { memory } = await import("../memory/index.js");
  type MemHandle = import("../adapter/index.js").DriverHandle;
  type OutputEvent = import("../adapter/index.js").OutputEvent;
  const mem = memory({ idPrefix: "cf" });
  const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
  const enc = new TextEncoder();

  class SandboxFileError extends Error {
    readonly code: string;
    readonly operation: string;
    readonly path: string;
    readonly detail: string;
    constructor(
      code: string,
      operation: string,
      path: string,
      detail = `${operation} '${path}': ${code}`
    ) {
      super(detail);
      this.name = "SandboxFileError";
      this.code = code;
      this.operation = operation;
      this.path = path;
      this.detail = detail;
    }
    static is(cause: unknown): cause is SandboxFileError {
      return (
        cause instanceof Error &&
        cause.name === "SandboxFileError" &&
        "code" in cause
      );
    }
  }

  class SandboxBackupError extends Error {
    readonly code: string;
    readonly operation: string;
    readonly path: string;
    readonly detail: string;
    constructor(
      code: string,
      operation: string,
      path: string,
      detail = `${operation} '${path}': ${code}`
    ) {
      super(detail);
      this.name = "SandboxBackupError";
      this.code = code;
      this.operation = operation;
      this.path = path;
      this.detail = detail;
    }
    static is(cause: unknown): cause is SandboxBackupError {
      return (
        cause instanceof Error &&
        cause.name === "SandboxBackupError" &&
        "code" in cause
      );
    }
  }

  class DirectoryBackupGateway {
    fetch() {
      return new Response("ok");
    }
  }
  class S3Gateway {
    fetch() {
      return new Response("ok");
    }
  }

  interface FakeContainerBox {
    id: string;
    running: boolean;
    vm: MemHandle;
    image: string;
    labels: Record<string, string>;
    env: Record<string, string>;
    storage: Map<string, unknown>;
    pendingRestore?: Promise<void>;
    monitorResolve?: () => void;
  }

  const boxes = new Map<string, FakeContainerBox>();
  const savedSnapshots = new Map<
    string,
    { dirs: string[]; files: Map<string, Uint8Array> }
  >();
  const savedBackups = new Map<string, string>();
  let snapSeq = 0;
  let pidSeq = 10;

  async function captureVmFs(
    vm: MemHandle
  ): Promise<{ dirs: string[]; files: Map<string, Uint8Array> }> {
    const dirs: string[] = [];
    const files = new Map<string, Uint8Array>();
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await vm.listDir!(dir, ctx);
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.type === "dir") {
          dirs.push(e.path);
          await walk(e.path);
        } else if (e.type === "file") {
          files.set(e.path, await vm.readFile(e.path, ctx));
        }
      }
    };
    await walk("/");
    return { dirs, files };
  }

  async function restoreVmFs(
    vm: MemHandle,
    snap: { dirs: string[]; files: Map<string, Uint8Array> }
  ) {
    for (const d of snap.dirs) {
      await vm.mkdir!(d, true, ctx);
    }
    for (const [p, data] of snap.files) {
      const parent = p.slice(0, p.lastIndexOf("/")) || "/";
      if (parent !== "/") {
        await vm.mkdir!(parent, true, ctx);
      }
      await vm.writeFile(p, data, ctx);
    }
  }

  class Files {
    readonly #box: FakeContainerBox;
    constructor(container: { __box: FakeContainerBox }) {
      this.#box = container.__box;
    }
    async readFile(path: string): Promise<Response> {
      try {
        const bytes = await this.#box.vm.readFile(path, ctx);
        return new Response(new Uint8Array(bytes));
      } catch {
        throw new SandboxFileError("ENOENT", "readFile", path);
      }
    }
    async writeFile(
      path: string,
      content:
        | string
        | ArrayBuffer
        | ArrayBufferView
        | Blob
        | ReadableStream<Uint8Array>
    ): Promise<void> {
      const parent = path.slice(0, path.lastIndexOf("/")) || "/";
      if (parent !== "/") {
        try {
          await this.#box.vm.stat!(parent, ctx);
        } catch {
          throw new SandboxFileError("ENOENT", "writeFile", path);
        }
      }
      let bytes: Uint8Array;
      if (typeof content === "string") {
        bytes = enc.encode(content);
      } else if (content instanceof ReadableStream) {
        const chunks: Uint8Array[] = [];
        const r = content.getReader();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          chunks.push(value);
        }
        const total = chunks.reduce((a, b) => a + b.byteLength, 0);
        bytes = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          bytes.set(c, off);
          off += c.byteLength;
        }
      } else if (content instanceof Blob) {
        bytes = new Uint8Array(await content.arrayBuffer());
      } else if (ArrayBuffer.isView(content)) {
        bytes = new Uint8Array(
          content.buffer,
          content.byteOffset,
          content.byteLength
        );
      } else {
        bytes = new Uint8Array(content);
      }
      await this.#box.vm.writeFile(path, bytes, ctx);
    }
    async stat(path: string) {
      try {
        const s = await this.#box.vm.stat!(path, ctx);
        return {
          accessedAt: s.mtime ?? new Date(0),
          changedAt: s.mtime ?? new Date(0),
          gid: 0,
          mode: 0o644,
          modifiedAt: s.mtime ?? new Date(0),
          size: BigInt(s.size),
          type: s.type === "dir" ? "directory" : s.type,
          uid: 0,
        };
      } catch {
        throw new SandboxFileError("ENOENT", "stat", path);
      }
    }
    async lstat(path: string) {
      return this.stat(path);
    }
    async readDirectory(path: string) {
      try {
        const entries = await this.#box.vm.listDir!(path, ctx);
        return entries.map((e) => ({
          name: e.name,
          type: e.type === "dir" ? "directory" : e.type,
        }));
      } catch {
        throw new SandboxFileError("ENOENT", "readDirectory", path);
      }
    }
    async mkdir(path: string, options?: { recursive?: boolean }) {
      await this.#box.vm.mkdir!(path, options?.recursive ?? false, ctx);
    }
    async rename(source: string, destination: string) {
      try {
        await this.#box.vm.rename!(source, destination, ctx);
      } catch {
        throw new SandboxFileError("ENOENT", "rename", source);
      }
    }
    async remove(
      path: string,
      options?: { recursive?: boolean; force?: boolean }
    ) {
      try {
        await this.#box.vm.remove!(path, options?.recursive ?? false, ctx);
      } catch (error) {
        if (!options?.force) {
          throw new SandboxFileError("ENOENT", "remove", path, String(error));
        }
      }
    }
  }

  class DirectoryBackup {
    readonly #box: FakeContainerBox;
    constructor(
      container: { __box: FakeContainerBox },
      _gateway: unknown,
      _storage: unknown
    ) {
      this.#box = container.__box;
    }
    async intercept() {
      state.intercepts.push({ id: this.#box.id, kind: "backup" });
    }
    async backup(options: { dir: string; name?: string }) {
      const snap = await this.#box.vm.snapshot!({ name: options.name }, ctx);
      savedBackups.set(snap.id, options.dir);
      state.directoryBackups.push({
        dir: options.dir,
        id: this.#box.id,
        name: options.name,
      });
      return {
        dir: options.dir,
        format: "tar+zstd/1" as const,
        id: snap.id,
        sha256: "0".repeat(64),
        size: 128,
        ...(options.name ? { name: options.name } : {}),
      };
    }
    async restore(record: { id: string; dir: string }) {
      if (!savedBackups.has(record.id)) {
        throw new SandboxBackupError("BACKUP_NOT_FOUND", "restore", record.dir);
      }
      state.directoryRestores.push({
        backupId: record.id,
        id: this.#box.id,
      });
      await this.#box.vm.restoreSnapshot!(record.id, ctx);
    }
    async delete(record: { id: string }) {
      savedBackups.delete(record.id);
      state.directoryDeletes.push({
        backupId: record.id,
        id: this.#box.id,
      });
    }
  }

  /** Fake Workers WebSocketPair for PTY and preview bridges. */
  class FakeWebSocket extends EventTarget {
    peer!: FakeWebSocket;
    binaryType = "arraybuffer";
    accepted = false;
    closed = false;
    accept() {
      this.accepted = true;
    }
    send(data: string | ArrayBuffer | ArrayBufferView) {
      if (this.closed) return;
      const payload =
        typeof data === "string"
          ? data
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                .buffer
            : data;
      queueMicrotask(() => {
        if (!this.peer.closed) {
          this.peer.dispatchEvent(
            new MessageEvent("message", { data: payload })
          );
        }
      });
    }
    close(code = 1000, reason = "") {
      if (this.closed) return;
      this.closed = true;
      queueMicrotask(() => {
        this.dispatchEvent(new CloseEvent("close", { code, reason }));
        if (!this.peer.closed) {
          this.peer.closed = true;
          this.peer.dispatchEvent(new CloseEvent("close", { code, reason }));
        }
      });
    }
  }

  (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair =
    class WebSocketPair {
      0: FakeWebSocket;
      1: FakeWebSocket;
      constructor() {
        const a = new FakeWebSocket();
        const b = new FakeWebSocket();
        a.peer = b;
        b.peer = a;
        this[0] = a;
        this[1] = b;
      }
    };

  const makeContainer = (box: FakeContainerBox) => ({
    __box: box,
    get images() {
      return {
        python: "registry.example/python:latest",
        sandbox: "registry.example/sandbox:latest",
      };
    },
    get running() {
      return box.running;
    },
    start(options: {
      image?: string;
      containerSnapshot?: { id: string };
      labels?: Record<string, string>;
      env?: Record<string, string>;
    }) {
      box.running = true;
      box.image = options.image ?? "";
      box.labels = options.labels ?? {};
      box.env = options.env ?? {};
      state.startCalls.push({ id: box.id, options });
      if (options.containerSnapshot) {
        const snapFs = savedSnapshots.get(options.containerSnapshot.id);
        if (snapFs) {
          box.pendingRestore = restoreVmFs(box.vm, snapFs);
        }
      }
    },
    async monitor() {
      await new Promise<void>((r) => {
        box.monitorResolve = r;
      });
    },
    async destroy() {
      box.running = false;
      state.destroyed.push(box.id);
      box.monitorResolve?.();
      box.vm = await mem.create({}, ctx);
    },
    getTcpPort(port: number) {
      return {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const req =
            input instanceof Request ? input : new Request(input, init);
          state.tcpFetchCalls.push({
            id: box.id,
            method: req.method,
            port,
            url: req.url,
          });
          if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
            const pair = new (
              globalThis as unknown as {
                WebSocketPair: new () => { 0: FakeWebSocket; 1: FakeWebSocket };
              }
            ).WebSocketPair();
            pair[1].accept();
            return Object.assign(new Response(null), { webSocket: pair[0] });
          }
          return new Response(`proxied:${port}:${new URL(req.url).pathname}`, {
            status: 200,
          });
        },
      };
    },
    async setInactivityTimeout(ms: number) {
      state.inactivityTimeouts.push({ id: box.id, ms });
    },
    async interceptAllOutboundHttp() {
      state.intercepts.push({ id: box.id, kind: "http-all" });
    },
    async interceptOutboundHttp(addr: string) {
      state.intercepts.push({ addr, id: box.id, kind: "http" });
    },
    async interceptOutboundHttps(addr: string) {
      state.intercepts.push({ addr, id: box.id, kind: "https" });
    },
    async snapshotContainer(options?: { name?: string }) {
      if (box.pendingRestore) {
        await box.pendingRestore;
      }
      const fsSnap = await captureVmFs(box.vm);
      const snapId = `snap_${++snapSeq}`;
      savedSnapshots.set(snapId, fsSnap);
      state.containerSnapshots.push({
        id: box.id,
        name: options?.name,
        snapId,
      });
      return { id: snapId, name: options?.name, size: 1024 };
    },
    async inspect() {
      return box.running ? { image: box.image, labels: box.labels } : null;
    },
    async exec(
      argv: string[],
      options?: {
        cwd?: string;
        env?: Record<string, string>;
        pty?: boolean | { cols?: number; rows?: number };
        stdin?: ReadableStream<Uint8Array> | "pipe";
        signal?: AbortSignal;
      }
    ) {
      if (box.pendingRestore) {
        await box.pendingRestore;
        box.pendingRestore = undefined;
      }
      // Skip CA trust shell check in offline fake.
      if (
        argv[0] === "sh" &&
        argv[1] === "-c" &&
        argv[2]?.includes("ca-certificates")
      ) {
        return {
          exitCode: Promise.resolve(0),
          isPty: false,
          kill() {},
          pid: 1,
          resize() {},
          stderr: null,
          stdin: null,
          stdout: null,
        };
      }
      if (options?.pty) {
        const dims = typeof options.pty === "object" ? options.pty : {};
        const pty = await box.vm.createPty!(
          {
            cols: dims.cols,
            cwd: options.cwd,
            env: options.env,
            rows: dims.rows,
          },
          ctx
        );
        const stdout = new ReadableStream<Uint8Array>({
          async start(c) {
            for await (const chunk of pty.output) {
              c.enqueue(chunk);
            }
            c.close();
          },
        });
        const stdin = new WritableStream<Uint8Array>({
          async write(chunk) {
            await pty.write(chunk);
          },
          async close() {
            await pty.kill();
          },
        });
        return {
          exitCode: pty.wait(),
          isPty: true,
          kill: () => void pty.kill(),
          pid: ++pidSeq,
          resize: (cols: number, rows: number) => void pty.resize(cols, rows),
          stderr: null,
          stdin,
          stdout,
        };
      }

      const cmd =
        argv[0] === "sh" && argv[1] === "-c" ? argv[2]! : argv.join(" ");

      const stdinChunks: Uint8Array[] = [];
      let resolveStdinClosed!: () => void;
      const stdinClosed = new Promise<void>((r) => {
        resolveStdinClosed = r;
      });
      const hasPipeStdin = options?.stdin === "pipe";
      const stdin = hasPipeStdin
        ? new WritableStream<Uint8Array>({
            write(chunk) {
              stdinChunks.push(chunk);
            },
            close() {
              resolveStdinClosed();
            },
          })
        : null;

      let procRef: ReturnType<MemHandle["exec"]> | undefined;
      let killed = false;
      const startExec = async () => {
        if (hasPipeStdin && (cmd === "cat" || cmd.trim() === "cat")) {
          await Promise.race([
            stdinClosed,
            new Promise((r) => setTimeout(r, 200)),
          ]);
        }
        const total = stdinChunks.reduce((a, b) => a + b.byteLength, 0);
        const stdinBytes = new Uint8Array(total);
        let off = 0;
        for (const c of stdinChunks) {
          stdinBytes.set(c, off);
          off += c.byteLength;
        }
        procRef = box.vm.exec(
          cmd,
          {
            cwd: options?.cwd,
            env: { ...box.env, ...options?.env },
            signal: options?.signal,
            ...(total > 0 ? { stdin: stdinBytes } : {}),
          },
          ctx
        );
        if (killed) {
          await procRef.kill();
        }
        return procRef;
      };
      const execPromise = startExec();

      let resolveExit!: (n: number) => void;
      const exitCode = new Promise<number>((r) => {
        resolveExit = r;
      });

      let outCtrl!: ReadableStreamDefaultController<Uint8Array>;
      let errCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          outCtrl = c;
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(c) {
          errCtrl = c;
        },
      });

      void (async () => {
        const exec = await execPromise;
        for await (const ev of exec as AsyncIterable<OutputEvent>) {
          if (ev.type === "stdout") {
            outCtrl.enqueue(enc.encode(ev.data));
          } else if (ev.type === "stderr") {
            errCtrl.enqueue(enc.encode(ev.data));
          } else if (ev.type === "exit") {
            outCtrl.close();
            errCtrl.close();
            resolveExit(ev.exitCode);
            return;
          }
        }
        outCtrl.close();
        errCtrl.close();
        resolveExit(0);
      })();

      return {
        exitCode,
        isPty: false,
        kill: () => {
          killed = true;
          void execPromise.then((p) => p.kill());
        },
        pid: ++pidSeq,
        resize: () => {},
        stderr,
        stdin,
        stdout,
      };
    },
  });

  runtime.getVM = async (id: string) => {
    let box = boxes.get(id);
    if (!box) {
      box = {
        env: {},
        id,
        image: "",
        labels: {},
        running: false,
        storage: new Map(),
        vm: await mem.create({}, ctx),
      };
      boxes.set(id, box);
    }
    return box;
  };
  runtime.storageFor = (id: string) => boxes.get(id)!.storage;
  runtime.makeDOState = async (id: string) => {
    const box = (await runtime.getVM(id)) as FakeContainerBox;
    const { Outbound } = await import("./worker.js");
    return {
      blockConcurrencyWhile: (fn: () => Promise<unknown>) => fn(),
      container: makeContainer(box),
      exports: {
        DirectoryBackupGateway: () => new DirectoryBackupGateway(),
        Outbound: ({ props }: { props: unknown }) => {
          const ep = new Outbound({ props, waitUntil() {} }, {});
          return {
            fetch: (req: Request) => ep.fetch(req),
          };
        },
      },
      id: { name: id, toString: () => id },
      storage: {
        async delete(key: string) {
          return box.storage.delete(key);
        },
        async deleteAll() {
          box.storage.clear();
          boxes.delete(id);
        },
        async get(key: string) {
          return box.storage.get(key);
        },
        async put(key: string, val: unknown) {
          box.storage.set(key, val);
        },
      },
      waitUntil() {},
    };
  };

  state.ids = () => [...boxes.keys()].filter((k) => boxes.get(k)?.running);
  state.reset = () => {
    boxes.clear();
    savedSnapshots.clear();
    savedBackups.clear();
    for (const k of [
      "startCalls",
      "inactivityTimeouts",
      "intercepts",
      "containerSnapshots",
      "directoryBackups",
      "directoryRestores",
      "directoryDeletes",
      "tcpFetchCalls",
      "destroyed",
    ] as const) {
      state[k].length = 0;
    }
  };

  return {
    DirectoryBackup,
    DirectoryBackupGateway,
    Files,
    S3Gateway,
    SandboxBackupError,
    SandboxFileError,
  };
});

async function makeBinding() {
  const { Sandbox } = await import("./worker.js");
  const instances = new Map<string, InstanceType<typeof Sandbox>>();
  const getByName = (id: string) => {
    const methodProxy = new Proxy(
      {},
      {
        get(_target, prop: string) {
          return async (...args: unknown[]) => {
            let inst = instances.get(id);
            if (!inst) {
              const doState = await (
                runtime.makeDOState as (name: string) => Promise<unknown>
              )(id);
              inst = new Sandbox(doState as never, {});
              instances.set(id, inst);
            }
            if (prop === "fetch") {
              const req =
                args[0] instanceof Request
                  ? args[0]
                  : new Request(args[0] as string, args[1] as RequestInit);
              return inst.fetch(req);
            }
            const fn = (
              inst as unknown as Record<string, (...a: unknown[]) => unknown>
            )[prop];
            if (typeof fn !== "function") {
              throw new TypeError(`Unknown Sandbox DO method: ${prop}`);
            }
            return fn.apply(inst, args);
          };
        },
      }
    );
    return methodProxy;
  };
  return {
    get: (idObj: { name: string }) => getByName(idObj.name),
    getByName,
    idFromName: (name: string) => ({ name }),
  };
}

const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeEach(() => {
  state.reset();
});

describe("cloudflare 1.0 adapter: conformance (offline, fake worker/container)", () => {
  beforeAll(() => {
    warn.mockClear();
  });
  afterAll(() => {
    warn.mockClear();
  });

  it("passes the full conformance suite against the 1.0 Sandbox DO", async () => {
    const binding = await makeBinding();
    const report = await runConformance(
      cloudflare({ binding, previewOrigin: "https://worker.test" }),
      {
        expectedCaps: {
          codeInterpreter: "unsupported",
          egressControl: "native",
          exposePort: "native",
          filesWatch: "unsupported",
          fork: "emulated",
          list: "unsupported",
          privatePreview: "native",
          proxiedFetch: "native",
          pty: "native",
          snapshot: "native",
          statefulKernel: "unsupported",
          stdin: "native",
        },
        live: true,
      }
    );
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "verify: key check succeeds without creating",
        "exec: stdin option is delivered",
        "ports: expose returns https + wss URLs",
        "ports: private preview carries auth",
        "pty: interactive echo + exit code",
        "network: set egress policy",
        "snapshots: create returns a ref",
        "fork: clone sees parent files",
        "exec: kill process by id",
      ])
    );
    expect(state.ids()).toEqual([]);
  }, 60_000);
});

describe("cloudflare 1.0 adapter: spec mapping", () => {
  it("maps template, resources, metadata labels, lifecycle, env, secrets and network", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({ binding }).create(
      {
        env: { A: "1" },
        lifecycle: { idleTimeoutMs: 90_000 },
        metadata: { team: "infra" },
        name: "box-1",
        network: {
          domains: ["pypi.org"],
          inject: [
            {
              domains: ["api.example.com"],
              headers: { Authorization: { name: "API_KEY" } },
            },
          ],
          mode: "allow-list",
        },
        resources: { diskMB: 12_000, memoryMB: 6144, vcpus: 1 },
        secrets: [
          { name: "TOKEN", value: "s" },
          { mode: "egress", name: "API_KEY", value: "sec" },
        ],
        template: "python",
      },
      ctx
    );
    expect(h.id).toBe("box-1");
    expect(state.startCalls[0]).toEqual({
      id: "box-1",
      options: {
        enableInternet: true,
        env: { A: "1", TOKEN: "s" },
        image: "registry.example/python:latest",
        instance: "standard-2",
        labels: { team: "infra" },
      },
    });
    expect(state.inactivityTimeouts).toEqual([{ id: "box-1", ms: 90_000 }]);
    expect(state.intercepts.map((i) => i.kind)).toEqual(["http-all", "https"]);
    expect((await h.getInfo(ctx)).state).toBe("running");
  });

  it("maps custom resources and rejects below-minimum resources", async () => {
    const binding = await makeBinding();
    await cloudflare({ binding }).create(
      {
        name: "custom-box",
        resources: { diskMB: 5000, memoryMB: 2048, vcpus: 1.5 },
      },
      ctx
    );
    expect(state.startCalls[0]?.options).toMatchObject({
      instance: { diskMb: 5000, memoryMib: 2048, vcpu: 1.5 },
    });

    await expect(
      cloudflare({ binding }).create(
        { resources: { diskMB: 500, memoryMB: 128, vcpus: 0.01 } },
        ctx
      )
    ).rejects.toMatchObject({ code: "Validation" });
  });

  it("uses idempotencyKey as the Durable Object name and rejects unsupported fields", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({ binding }).create(
      {},
      { ...ctx, idempotencyKey: "idem-1" }
    );
    expect(h.id).toBe("idem-1");

    const p = cloudflare({ binding });
    await expect(p.create({ region: "weur" }, ctx)).rejects.toThrow(/region/);
    await expect(
      p.create({ volumes: [{ id: "b", mountPath: "/data" }] }, ctx)
    ).rejects.toThrow(/volumes/);
    await expect(p.create({ resources: { gpu: "A10G" } }, ctx)).rejects.toThrow(
      /GPU/
    );
  });

  it("supports interactive spawn() writeStdin/closeStdin and connectProcess", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({ name: "stdin-box" });
    const proc = await sb.commands.spawn("cat");
    await proc.writeStdin("hello ");
    await proc.writeStdin("world");
    await proc.closeStdin();
    const res = await proc.wait();
    expect(res.stdout).toBe("hello world");

    const reattached = await sb.commands.connect(proc.id);
    const replay = await reattached.wait();
    expect(replay.stdout).toBe("hello world");
    await sb.destroy();
  });
});

describe("cloudflare 1.0 adapter: snapshots, DirectoryBackup, previews, egress", () => {
  it("supports native container snapshots and in-place restore", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({ name: "snap-box" });
    await sb.files.write("/tmp/hello.txt", "v1");
    const snap = await sb.snapshots.create({ name: "cp1" });
    expect(snap.id.startsWith("cf1:ct:")).toBe(true);
    await expect(sb.snapshots.delete(snap)).rejects.toMatchObject({
      code: "NotSupported",
    });

    await sb.files.write("/tmp/hello.txt", "v2");
    await sb.snapshots.restore(snap);
    expect(await (await sb.files.read("/tmp/hello.txt")).text()).toBe("v1");

    const sb2 = await client.create({ fromSnapshot: snap });
    expect(await (await sb2.files.read("/tmp/hello.txt")).text()).toBe("v1");
    await sb.destroy();
    await sb2.destroy();
  });

  it("supports DirectoryBackup mode (backup, restore, delete) and intercept ordering", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({
        backupBucket: "BACKUP_BUCKET",
        backupPrefix: "ws/",
        binding,
        snapshotDir: "/tmp/app",
      }),
      telemetry: false,
    });
    const sb = await client.create({
      name: "backup-box",
      network: { mode: "allow-all" },
    });
    await sb.files.write("/tmp/app/a.txt", "saved");
    const snap = await sb.snapshots.create({ name: "b1" });
    expect(snap.id.startsWith("cf1:bk:")).toBe(true);
    expect(state.directoryBackups[0]?.dir).toBe("/tmp/app");
    // Backup intercept must register BEFORE catch-all Outbound intercepts.
    expect(state.intercepts.map((i) => i.kind)).toEqual([
      "backup",
      "http-all",
      "https",
    ]);

    await sb.files.write("/tmp/app/a.txt", "dirty");
    await sb.snapshots.restore(snap);
    expect(state.directoryRestores).toHaveLength(1);
    expect(await (await sb.files.read("/tmp/app/a.txt")).text()).toBe("saved");

    await sb.snapshots.delete(snap);
    expect(state.directoryDeletes).toHaveLength(1);
    await sb.destroy();
  });

  it("routes path-based and subdomain previews via handlePreviewRequest", async () => {
    const binding = await makeBinding();

    const hPath = await cloudflare({
      binding,
      previewOrigin: "https://worker.example.com",
    }).create({ name: "app-1" }, ctx);
    const priv = await hPath.exposePort!(8080, { private: true }, ctx);
    expect(priv.url).toBe(
      "https://worker.example.com/__sbox/preview/app-1/8080/"
    );
    expect(priv.auth).toMatchObject({ param: "token", type: "query" });

    const token = (priv.auth as { token: string }).token;
    const unauth = await handlePreviewRequest(
      new Request("https://worker.example.com/__sbox/preview/app-1/8080/hi"),
      binding
    );
    expect(unauth?.status).toBe(404);

    const ok = await handlePreviewRequest(
      new Request(
        `https://worker.example.com/__sbox/preview/app-1/8080/hi?token=${token}`
      ),
      binding
    );
    expect(ok?.status).toBe(200);
    expect(await ok?.text()).toBe("proxied:8080:/hi");

    const hDom = await cloudflare({
      binding,
      previewDomain: "previews.example.com",
    }).create({ name: "app-1" }, ctx);
    const sub = await hDom.exposePort!(3000, { private: true }, ctx);
    expect(sub.url).toMatch(
      /^https:\/\/3000-app-1-[a-f0-9]+\.previews\.example\.com\/$/
    );
    expect(sub.auth).toEqual({ type: "signed-url" });

    const subRes = await handlePreviewRequest(
      new Request(`${sub.url}hello`),
      binding,
      { previewDomain: "previews.example.com" }
    );
    expect(subRes?.status).toBe(200);
    expect(await subRes?.text()).toBe("proxied:3000:/hello");
  });

  it("evaluates Outbound rules including allow, deny, and header injection", () => {
    const rules = toOutboundRules(
      {
        deny: { domains: ["evil.com"] },
        domains: ["*.github.com", "api.openai.com"],
        inject: [
          {
            domains: ["api.openai.com"],
            headers: {
              Authorization: { name: "OPENAI_KEY" },
              "X-Custom": "static",
            },
          },
        ],
        mode: "allow-list",
      },
      new Map([["OPENAI_KEY", "sk-inline"]])
    );

    expect(
      evaluateOutboundRequest(
        rules,
        new URL("https://evil.com/x"),
        new Headers()
      )
    ).toEqual({ action: "block" });
    expect(
      evaluateOutboundRequest(
        rules,
        new URL("https://example.com/x"),
        new Headers()
      )
    ).toEqual({ action: "block" });

    const allowed = evaluateOutboundRequest(
      rules,
      new URL("https://api.openai.com/v1/models"),
      new Headers()
    );
    expect(allowed.action).toBe("allow");
    if (allowed.action === "allow") {
      expect(allowed.headers.get("Authorization")).toBe("sk-inline");
      expect(allowed.headers.get("X-Custom")).toBe("static");
    }
  });
});

describe("cloudflare adapter: status, errors, verify, 0.12 compat", () => {
  it("maps 1.0 and 0.12 container states", () => {
    expect(mapCloudflareState({ running: true, status: "running" })).toBe(
      "running"
    );
    expect(mapCloudflareState({ running: false, status: "stopped" })).toBe(
      "stopped"
    );
    expect(mapCloudflareState({ running: false, status: "error" })).toBe(
      "error"
    );
    expect(mapCloudflareState({ status: "healthy" })).toBe("running");
    expect(
      mapCloudflareState({ exitCode: 2, status: "stopped_with_code" })
    ).toBe("error");
    expect(mapCloudflareState(undefined)).toBe("unknown");
  });

  it("maps 1.0 POSIX / backup codes and 0.12 SDK codes", () => {
    const e = (code: string, httpStatus?: number) =>
      Object.assign(new Error(code), { code, httpStatus });
    expect(mapCloudflareError(e("ENOENT"))?.code).toBe("NotFound");
    expect(mapCloudflareError(e("EEXIST"))?.code).toBe("Conflict");
    expect(mapCloudflareError(e("EACCES"))?.code).toBe("Unauthorized");
    expect(mapCloudflareError(e("EINVAL"))?.code).toBe("Validation");
    expect(mapCloudflareError(e("ENOSPC"))?.code).toBe("QuotaExceeded");
    expect(mapCloudflareError(e("BACKUP_NOT_FOUND"))?.code).toBe("NotFound");
    expect(mapCloudflareError(e("BACKUP_TRANSFER"))?.retryable).toBe(true);
    expect(mapCloudflareError(e("FILE_NOT_FOUND", 404))?.code).toBe("NotFound");
    expect(mapCloudflareError(e("PORT_IN_USE", 409))?.code).toBe("Conflict");
    expect(mapCloudflareError(e("X", 429))?.code).toBe("QuotaExceeded");
  });

  it("verify checks the binding without touching a sandbox", async () => {
    const binding = await makeBinding();
    await expect(cloudflare({ binding }).verify!(ctx)).resolves.toBeUndefined();
    await expect(
      cloudflare({ binding: {} as never }).verify!(ctx)
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(state.startCalls).toHaveLength(0);
  });

  it("declares the 1.0 capability table", async () => {
    const binding = await makeBinding();
    const p = cloudflare({ binding });
    expect(p.capabilities).toBe(CLOUDFLARE_CAPS);
    expect(p.flags.previewModel).toBe("subdomain");
    expect(p.flags.stdinNative).toBe(true);
    expect(p.list).toBeUndefined();
    expect(p.volumes).toBeUndefined();
    expect(CLOUDFLARE_V0_CAPS.codeInterpreter).toBe("native");
  });

  it("keeps the 0.12 driver path working for legacy callers", async () => {
    const calls: string[] = [];
    const fakeStub: V0Sandbox = {
      async containerFetch(url) {
        return new Response(`v0:${url}`);
      },
      async createBackup(o) {
        return { dir: o.dir, id: "bk0" };
      },
      async createCodeContext(o) {
        return { id: "ctx0", language: o?.language ?? "python" };
      },
      async createSession() {
        throw new Error("unused");
      },
      async destroy() {
        calls.push("destroy");
      },
      async exec() {
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      async getProcess() {
        return null;
      },
      async getSession() {
        throw new Error("unused");
      },
      async getState() {
        return { status: "running" };
      },
      async killProcess() {},
      async listFiles() {
        return { files: [] };
      },
      async listProcesses() {
        return [];
      },
      async mkdir() {},
      async readFile() {
        return {
          content: Buffer.from("hi").toString("base64"),
          encoding: "base64",
        };
      },
      async renameFile() {},
      async restoreBackup() {
        calls.push("restoreBackup");
      },
      async runCode() {
        return { logs: { stderr: [], stdout: [] }, results: [{ text: "42" }] };
      },
      async setAllowedHosts(h) {
        calls.push(`allow:${h.join(",")}`);
      },
      async setDeniedHosts(h) {
        calls.push(`deny:${h.join(",")}`);
      },
      async setEnvVars() {},
      async setSleepAfter() {},
      async startProcess(cmd) {
        calls.push(`start:${cmd}`);
        return { command: cmd, id: "p0", status: "running" };
      },
      async stop() {},
      async streamProcessLogs() {
        return new ReadableStream({
          start(c) {
            c.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ data: "ok\n", type: "stdout" })}\n\n`
              )
            );
            c.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ exitCode: 0, type: "exit" })}\n\n`
              )
            );
            c.close();
          },
        });
      },
      tunnels: {
        async destroy() {},
        async get(port) {
          return { id: "t0", port, url: `https://q${port}.trycloudflare.com` };
        },
        async list() {
          return [];
        },
      },
      async watch() {
        return new ReadableStream({ start: (c) => c.close() });
      },
      async writeFile() {},
    };
    const fakeV0Mod: V0Module = {
      getSandbox: () => fakeStub,
      async *parseSSEStream<T>(stream: ReadableStream<Uint8Array>) {
        const text = await new Response(stream).text();
        for (const frame of text.split("\n\n")) {
          if (frame.startsWith("data: ")) {
            yield JSON.parse(frame.slice(6)) as T;
          }
        }
      },
    };
    const d0 = createV0Driver(
      { binding: { idFromName: (n: string) => ({ n }) } },
      fakeV0Mod
    );
    const h = await d0.create({ name: "v0-box" }, ctx);
    const out: string[] = [];
    for await (const ev of h.exec("echo ok", {}, ctx)) {
      if (ev.type === "stdout") out.push(ev.data);
    }
    expect(out.join("")).toBe("ok\n");
    const codeRes = await h.runCode!("print(42)", {}, ctx);
    expect(codeRes.results[0]?.text).toBe("42");
    await applyEgress(fakeStub, { domains: ["a.com"], mode: "allow-list" });
    expect(calls).toContain("allow:a.com");
    expect(encodeBackupRef({ dir: "/workspace", id: "b1" })).toBe(
      "b1:/workspace"
    );
    expect(decodeBackupRef("b1:/workspace", "/fallback")).toEqual({
      dir: "/workspace",
      id: "b1",
    });

    // Calling cloudflareV0 against 1.0 module rejects clearly.
    await expect(
      cloudflareV0({ binding: { idFromName: (n: string) => ({ n }) } }).verify!(
        ctx
      )
    ).rejects.toThrow(/`cloudflareV0\(\)` requires/);
  });
});
