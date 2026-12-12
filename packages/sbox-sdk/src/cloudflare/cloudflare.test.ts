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
  __setLoadedForTesting,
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
import {
  decodeSandboxLabel,
  decodeV1SnapshotRef,
  encodePreviewSubdomain,
  encodeSandboxLabel,
  encodeV1SnapshotRef,
  fromBase32,
  parsePreviewSubdomain,
  toBase32,
} from "./shared.js";
import { createV0Driver, resetV0WarningForTesting } from "./v0.js";
import type { V0Module, V0Sandbox } from "./v0.js";

interface FakeState {
  startCalls: { id: string; options: unknown }[];
  inactivityTimeouts: { id: string; ms: number }[];
  intercepts: { id: string; kind: string; addr?: string }[];
  containerSnapshots: { id: string; snapId: string; name?: string }[];
  directoryBackups: { id: string; dir: string; name?: string }[];
  directoryRestores: { id: string; backupId: string }[];
  directoryDeletes: { id: string; backupId: string }[];
  tcpFetchCalls: {
    id: string;
    port: number;
    url: string;
    method: string;
    body: string;
    headers: Record<string, string>;
  }[];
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
  /** When true, the fake Worker exports no `Outbound` entrypoint. */
  omitOutbound: false,
  tcpFetchHandler: undefined as
    | ((
        req: Request,
        port: number,
        id: string
      ) => Response | Promise<Response> | undefined)
    | undefined,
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

  const headersToRecord = (h: Headers): Record<string, string> => {
    const out: Record<string, string> = {};
    // oxlint-disable-next-line unicorn/no-array-for-each -- Headers iteration needs DOM.Iterable, which the vitest typecheck config lacks
    h.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  };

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
  const savedBackups = new Map<string, { dir: string; snapId: string }>();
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
      // Real backup ids are UUIDs; sbox-sdk validates that on restore.
      const backupId = globalThis.crypto.randomUUID();
      savedBackups.set(backupId, { dir: options.dir, snapId: snap.id });
      state.directoryBackups.push({
        dir: options.dir,
        id: this.#box.id,
        name: options.name,
      });
      return {
        dir: options.dir,
        format: "tar+zstd/1" as const,
        id: backupId,
        sha256: "0".repeat(64),
        size: 128,
        ...(options.name ? { name: options.name } : {}),
      };
    }
    async restore(record: { id: string; dir: string }) {
      const saved = savedBackups.get(record.id);
      if (!saved) {
        throw new SandboxBackupError("BACKUP_NOT_FOUND", "restore", record.dir);
      }
      state.directoryRestores.push({
        backupId: record.id,
        id: this.#box.id,
      });
      await this.#box.vm.restoreSnapshot!(saved.snapId, ctx);
    }
    async delete(record: { id: string }) {
      savedBackups.delete(record.id);
      state.directoryDeletes.push({
        backupId: record.id,
        id: this.#box.id,
      });
    }
  }

  // `CloseEvent` is not a global before Node 23; a plain Event with the same fields suffices.
  const closeEvent = (code: number, reason: string): Event =>
    Object.assign(new Event("close"), { code, reason });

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
        this.dispatchEvent(closeEvent(code, reason));
        if (!this.peer.closed) {
          this.peer.closed = true;
          this.peer.dispatchEvent(closeEvent(code, reason));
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
            body: req.body ? await req.clone().text() : "",
            headers: headersToRecord(req.headers),
            id: box.id,
            method: req.method,
            port,
            url: req.url,
          });
          if (runtime.tcpFetchHandler) {
            const custom = await runtime.tcpFetchHandler(req, port, box.id);
            if (custom) {
              return custom;
            }
          }
          if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
            const pair = new (
              globalThis as unknown as {
                WebSocketPair: new () => { 0: FakeWebSocket; 1: FakeWebSocket };
              }
            ).WebSocketPair();
            pair[1].accept();
            // Echo server inside the "container".
            pair[1].addEventListener("message", (ev) => {
              pair[1].send(`echo:${(ev as MessageEvent).data}`);
            });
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
        ...(runtime.omitOutbound
          ? {}
          : {
              Outbound: ({ props }: { props: unknown }) => {
                const ep = new Outbound({ props, waitUntil() {} }, {});
                return {
                  fetch: (req: Request) => ep.fetch(req),
                };
              },
            }),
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
    runtime.tcpFetchHandler = undefined;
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
  runtime.omitOutbound = false;
  __setLoadedForTesting(null);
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
      /^https:\/\/3000-n[a-z2-7]+-[a-z2-7]{26}\.previews\.example\.com\/$/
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

// ---------------------------------------------------------------------------
// PR #85 review fixes
// ---------------------------------------------------------------------------

const PREVIEW_DOMAIN = "previews.example.com";
const PREVIEW_ORIGIN = "https://worker.test";

function pathPreview(id: string, port: number, rest = "", query = ""): string {
  return `${PREVIEW_ORIGIN}/__sbox/preview/${encodeURIComponent(id)}/${port}/${rest}${query}`;
}

describe("review fixes: preview forwarding (H1, M3)", () => {
  it("path previews keep method, body and headers (POST)", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "post-box" }, ctx);
    await h.exposePort!(8080, {}, ctx);

    const res = await handlePreviewRequest(
      new Request(pathPreview("post-box", 8080, "api", "?x=1"), {
        body: JSON.stringify({ a: 1 }),
        headers: { "content-type": "application/json", "x-app": "1" },
        method: "POST",
      }),
      binding
    );
    expect(res?.status).toBe(200);
    const call = state.tcpFetchCalls.at(-1)!;
    expect(call.method).toBe("POST");
    expect(call.body).toBe('{"a":1}');
    expect(call.headers["content-type"]).toBe("application/json");
    expect(call.headers["x-app"]).toBe("1");
    expect(call.headers["x-sbox-port"]).toBeUndefined();
    expect(new URL(call.url).pathname + new URL(call.url).search).toBe(
      "/api?x=1"
    );
  });

  it("subdomain previews keep method/body and forward a token-less host", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "sub-post" }, ctx);
    const p = await h.exposePort!(3000, { private: true }, ctx);
    const token = /-([a-z2-7]{26})\./.exec(p.url)![1]!;

    const res = await handlePreviewRequest(
      new Request(`${p.url}submit`, { body: "payload", method: "PUT" }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(res?.status).toBe(200);
    const call = state.tcpFetchCalls.at(-1)!;
    expect(call.method).toBe("PUT");
    expect(call.body).toBe("payload");
    expect(call.url).not.toContain(token);
  });

  it("bridges WebSockets through a path preview", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "ws-box" }, ctx);
    await h.exposePort!(8080, {}, ctx);

    const res = await handlePreviewRequest(
      new Request(pathPreview("ws-box", 8080, "sock"), {
        headers: { Upgrade: "websocket" },
      }),
      binding
    );
    const ws = (
      res as Response & {
        webSocket?: EventTarget & {
          accept(): void;
          send(d: string): void;
        };
      }
    ).webSocket;
    expect(ws).toBeTruthy();
    ws!.accept();
    const echoed = new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no echo")), 2000);
      ws!.addEventListener("message", (ev) => {
        clearTimeout(t);
        resolve(String((ev as MessageEvent).data));
      });
    });
    ws!.send("hi");
    expect(await echoed).toBe("echo:hi");
    expect(state.tcpFetchCalls.at(-1)!.headers.upgrade).toBe("websocket");
  });

  it("private path previews: query token sets a path-scoped HttpOnly cookie; token and cookie are stripped; Bearer is not accepted", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "priv-box" }, ctx);
    const p = await h.exposePort!(8080, { private: true }, ctx);
    const token = (p.auth as { token: string }).token;
    expect(token).toMatch(/^[a-z2-7]{26}$/);

    // Nothing, a wrong token, or an Authorization Bearer: all 404.
    const attempts: RequestInit[] = [
      {},
      { headers: { Cookie: `sbox_preview_token=${"a".repeat(26)}` } },
      { headers: { Authorization: `Bearer ${token}` } },
    ];
    for (const init of attempts) {
      const denied = await handlePreviewRequest(
        new Request(pathPreview("priv-box", 8080, "x"), init),
        binding
      );
      expect(denied?.status).toBe(404);
    }

    const first = await handlePreviewRequest(
      new Request(pathPreview("priv-box", 8080, "", `?token=${token}&keep=1`)),
      binding
    );
    expect(first?.status).toBe(200);
    const setCookie = first!.headers.get("Set-Cookie")!;
    expect(setCookie).toContain(`sbox_preview_token=${token}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Path=/__sbox/preview/priv-box/8080/");
    expect(setCookie).toContain("Secure");
    const forwardedFirst = new URL(state.tcpFetchCalls.at(-1)!.url);
    expect(forwardedFirst.searchParams.has("token")).toBe(false);
    expect(forwardedFirst.searchParams.get("keep")).toBe("1");

    // Sub-resource: cookie only. App cookie + app Authorization pass through,
    // the sbox cookie does not.
    const sub = await handlePreviewRequest(
      new Request(pathPreview("priv-box", 8080, "app.js"), {
        headers: {
          Authorization: "Bearer app-secret",
          Cookie: `a=1; sbox_preview_token=${token}; b=2`,
        },
      }),
      binding
    );
    expect(sub?.status).toBe(200);
    expect(sub!.headers.get("Set-Cookie")).toBeNull();
    const forwarded = state.tcpFetchCalls.at(-1)!.headers;
    expect(forwarded.cookie).toBe("a=1; b=2");
    expect(forwarded.authorization).toBe("Bearer app-secret");
  });

  it("leaves an app's own malformed ?token= alone on public previews, and 404s a stray %", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "pub-box" }, ctx);
    await h.exposePort!(8080, {}, ctx);
    const res = await handlePreviewRequest(
      new Request(pathPreview("pub-box", 8080, "", "?token=app-own")),
      binding
    );
    expect(res?.status).toBe(200);
    expect(res!.headers.get("Set-Cookie")).toBeNull();
    expect(
      new URL(state.tcpFetchCalls.at(-1)!.url).searchParams.get("token")
    ).toBe("app-own");

    const bad = await handlePreviewRequest(
      new Request(`${PREVIEW_ORIGIN}/__sbox/preview/%zz/8080/`),
      binding
    );
    expect(bad?.status).toBe(404);
    const badPort = await handlePreviewRequest(
      new Request(`${PREVIEW_ORIGIN}/__sbox/preview/pub-box/80x/`),
      binding
    );
    expect(badPort?.status).toBe(404);
  });
});

describe("review fixes: preview token never reaches the app via headers", () => {
  /** Assert the token appears nowhere in the forwarded URL or any header. */
  function expectNoToken(
    call: { headers: Record<string, string>; url: string },
    token: string
  ) {
    expect(call.url.toLowerCase()).not.toContain(token);
    for (const [name, value] of Object.entries(call.headers)) {
      expect(value.toLowerCase(), `header ${name}`).not.toContain(token);
    }
  }

  async function subdomainPrivate(name: string) {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name }, ctx);
    const p = await h.exposePort!(3000, { private: true }, ctx);
    const token = /-([a-z2-7]{26})\./.exec(p.url)![1]!;
    const tokenHost = new URL(p.url).host;
    const publicHost = tokenHost.replace(`-${token}`, "");
    return { binding, p, publicHost, token, tokenHost };
  }

  it("subdomain: Host, Origin, Referer, X-Forwarded-Host and Forwarded are rewritten to the token-less host", async () => {
    const { binding, p, publicHost, token, tokenHost } =
      await subdomainPrivate("hdr-sub");
    const res = await handlePreviewRequest(
      new Request(`${p.url}page`, {
        headers: {
          Cookie: "a=1",
          Forwarded: `for=1.2.3.4;host=${tokenHost};proto=https`,
          Host: tokenHost,
          Origin: `https://${tokenHost}`,
          Referer: `https://${tokenHost}/prev?x=1`,
          "X-Forwarded-Host": tokenHost,
          "X-App": "keep",
        },
        method: "POST",
        body: "x",
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(res?.status).toBe(200);
    const call = state.tcpFetchCalls.at(-1)!;
    expectNoToken(call, token);
    expect(call.headers.host).toBe(publicHost);
    expect(call.headers.origin).toBe(`https://${publicHost}`);
    expect(call.headers.referer).toBe(`https://${publicHost}/prev?x=1`);
    expect(call.headers["x-forwarded-host"]).toBe(publicHost);
    expect(call.headers.forwarded).toBe(
      `for=1.2.3.4;host=${publicHost};proto=https`
    );
    // The app's own headers are untouched.
    expect(call.headers["x-app"]).toBe("keep");
    expect(call.headers.cookie).toBe("a=1");
  });

  it("subdomain: sets a token-less Host even when the client sent none, and drops stray headers that echo the token", async () => {
    const { binding, p, publicHost, token } =
      await subdomainPrivate("hdr-sub2");
    await handlePreviewRequest(
      new Request(p.url, {
        headers: { "X-Original-Host": p.url, "X-Other": "ok" },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    const call = state.tcpFetchCalls.at(-1)!;
    expectNoToken(call, token);
    expect(call.headers.host).toBe(publicHost);
    expect(call.headers["x-original-host"]).toBeUndefined();
    expect(call.headers["x-other"]).toBe("ok");
  });

  it("subdomain WebSocket upgrades: no forwarded header carries the token", async () => {
    const { binding, p, publicHost, token, tokenHost } =
      await subdomainPrivate("hdr-sub-ws");
    const res = await handlePreviewRequest(
      new Request(`${p.url}sock`, {
        headers: {
          Host: tokenHost,
          Origin: `https://${tokenHost}`,
          "Sec-WebSocket-Origin": `https://${tokenHost}`,
          Upgrade: "websocket",
        },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect((res as Response & { webSocket?: unknown }).webSocket).toBeTruthy();
    const call = state.tcpFetchCalls.at(-1)!;
    expect(call.headers.upgrade).toBe("websocket");
    expectNoToken(call, token);
    expect(call.headers.origin).toBe(`https://${publicHost}`);
    expect(call.headers["sec-websocket-origin"]).toBe(`https://${publicHost}`);
  });

  it("subdomain: forwarding from private preview A to private or public preview B never leaks A's token in any header", async () => {
    const binding = await makeBinding();
    const boxA = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "priv-a" }, ctx);
    const boxB = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "priv-b" }, ctx);

    const prevA = await boxA.exposePort!(3000, { private: true }, ctx);
    const tokenA = /-([a-z2-7]{26})\./.exec(prevA.url)![1]!;
    const tokenHostA = new URL(prevA.url).host;
    const publicHostA = tokenHostA.replace(`-${tokenA}`, "");

    const privB = await boxB.exposePort!(4000, { private: true }, ctx);
    const tokenB = /-([a-z2-7]{26})\./.exec(privB.url)![1]!;
    const tokenHostB = new URL(privB.url).host;
    const publicHostB = tokenHostB.replace(`-${tokenB}`, "");

    const pubB = await boxB.exposePort!(5000, { private: false }, ctx);
    const publicHostB5000 = new URL(pubB.url).host;

    // 1. Private preview A -> Private preview B (every header + stray leak headers)
    const resPriv = await handlePreviewRequest(
      new Request(`${privB.url}target`, {
        headers: {
          Forwarded: `for=1.2.3.4;host=${tokenHostA};proto=https, for=5.6.7.8;host=${tokenHostB}`,
          Host: tokenHostA,
          Origin: `https://${tokenHostA}`,
          Referer: `https://${tokenHostA}/dashboard?tab=1`,
          "Sec-WebSocket-Origin": `https://${tokenHostA}`,
          "X-App": "keep",
          "X-App-Token": tokenA,
          "X-Forwarded-Host": `${tokenHostA}, ${tokenHostB}`,
          "X-Original-Host": prevA.url,
        },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(resPriv?.status).toBe(200);
    const callPriv = state.tcpFetchCalls.at(-1)!;
    expectNoToken(callPriv, tokenA);
    expectNoToken(callPriv, tokenB);
    expect(callPriv.headers.host).toBe(publicHostB);
    expect(callPriv.headers.origin).toBe(`https://${publicHostA}`);
    expect(callPriv.headers.referer).toBe(
      `https://${publicHostA}/dashboard?tab=1`
    );
    expect(callPriv.headers["sec-websocket-origin"]).toBe(
      `https://${publicHostA}`
    );
    expect(callPriv.headers["x-forwarded-host"]).toBe(
      `${publicHostA}, ${publicHostB}`
    );
    expect(callPriv.headers.forwarded).toBe(
      `for=1.2.3.4;host=${publicHostA};proto=https, for=5.6.7.8;host=${publicHostB}`
    );
    expect(callPriv.headers["x-original-host"]).toBeUndefined();
    expect(callPriv.headers["x-app-token"]).toBeUndefined();
    expect(callPriv.headers["x-app"]).toBe("keep");

    // 2. Private preview A -> Public preview B (destination has no token, A still must not leak)
    const resPub = await handlePreviewRequest(
      new Request(`${pubB.url}public-page`, {
        headers: {
          Origin: `https://${tokenHostA}`,
          Referer: `https://${tokenHostA}/from-a`,
          "X-Original-Host": prevA.url,
        },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(resPub?.status).toBe(200);
    const callPub = state.tcpFetchCalls.at(-1)!;
    expectNoToken(callPub, tokenA);
    expect(callPub.headers.host).toBe(publicHostB5000);
    expect(callPub.headers.origin).toBe(`https://${publicHostA}`);
    expect(callPub.headers.referer).toBe(`https://${publicHostA}/from-a`);
    expect(callPub.headers["x-original-host"]).toBeUndefined();
  });

  it("subdomain: unrewritable Referer is dropped, while safe external Referer is kept", async () => {
    const { binding, p, token } = await subdomainPrivate("hdr-sub-ref");
    const { p: prevA, token: tokenA } = await subdomainPrivate("hdr-sub-ref-a");
    const tokenHostA = new URL(prevA.url).host;

    const cases: { referer: string; expected?: string }[] = [
      // Unparseable Referer containing A's host -> dropped
      { referer: `not a url https://${tokenHostA}/` },
      // Protocol-relative Referer -> dropped
      { referer: `//${tokenHostA}/path` },
      // Malformed private-label host under previewDomain -> dropped
      { referer: `https://3000-badlabel-${tokenA}.${PREVIEW_DOMAIN}/page` },
      // Preview authority embedded in an external query param -> dropped
      { referer: `https://other.example/?next=https://${tokenHostA}/` },
      // Safe external Referer -> kept
      {
        expected: "https://other.example/page?q=1",
        referer: "https://other.example/page?q=1",
      },
    ];

    for (const c of cases) {
      const res = await handlePreviewRequest(
        new Request(`${p.url}check`, {
          headers: { Referer: c.referer },
        }),
        binding,
        { previewDomain: PREVIEW_DOMAIN }
      );
      expect(res?.status).toBe(200);
      const call = state.tcpFetchCalls.at(-1)!;
      expectNoToken(call, token);
      expectNoToken(call, tokenA);
      expect(call.headers.referer).toBe(c.expected);
    }
  });

  it("path: ?token= is removed from Referer (other params and app Referer kept); unparseable Referer is dropped", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "hdr-path" }, ctx);
    const p = await h.exposePort!(8080, { private: true }, ctx);
    const token = (p.auth as { token: string }).token;
    const cookie = `sbox_preview_token=${token}`;

    const cases: { referer: string; expected?: string }[] = [
      {
        expected: `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path/8080/?keep=1`,
        referer: `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path/8080/?token=${token}&keep=1`,
      },
      {
        expected: `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path/8080/index`,
        referer: `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path/8080/index?token=${token}`,
      },
      // Not the preview's own URL: left alone.
      {
        expected: "https://other.example/page?q=1",
        referer: "https://other.example/page?q=1",
      },
      // Unparseable: deleted rather than forwarded.
      { referer: `not a url ${token}` },
    ];
    for (const c of cases) {
      const res = await handlePreviewRequest(
        new Request(pathPreview("hdr-path", 8080, "app.js"), {
          headers: { Cookie: cookie, Referer: c.referer },
        }),
        binding
      );
      expect(res?.status).toBe(200);
      const call = state.tcpFetchCalls.at(-1)!;
      expectNoToken(call, token);
      expect(call.headers.referer).toBe(c.expected);
    }

    // First request (token in the query) with an Origin: nothing leaks either.
    await handlePreviewRequest(
      new Request(pathPreview("hdr-path", 8080, "", `?token=${token}`), {
        headers: { Origin: PREVIEW_ORIGIN },
      }),
      binding
    );
    const first = state.tcpFetchCalls.at(-1)!;
    expectNoToken(first, token);
    expect(first.headers.origin).toBe(PREVIEW_ORIGIN);
  });

  it("path WebSocket upgrades: no forwarded header carries the token", async () => {
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewOrigin: PREVIEW_ORIGIN,
    }).create({ name: "hdr-path-ws" }, ctx);
    const p = await h.exposePort!(8080, { private: true }, ctx);
    const token = (p.auth as { token: string }).token;

    const res = await handlePreviewRequest(
      new Request(pathPreview("hdr-path-ws", 8080, "sock", `?token=${token}`), {
        headers: {
          Origin: PREVIEW_ORIGIN,
          Referer: `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path-ws/8080/?token=${token}`,
          "Sec-WebSocket-Origin": PREVIEW_ORIGIN,
          Upgrade: "websocket",
        },
      }),
      binding
    );
    expect((res as Response & { webSocket?: unknown }).webSocket).toBeTruthy();
    const call = state.tcpFetchCalls.at(-1)!;
    expect(call.headers.upgrade).toBe("websocket");
    expectNoToken(call, token);
    expect(call.headers.referer).toBe(
      `${PREVIEW_ORIGIN}/__sbox/preview/hdr-path-ws/8080/`
    );
  });
});

describe("review fixes: subdomain CORS origin contract", () => {
  it("maps reflected Access-Control-Allow-Origin back to the browser's tokenized origin (GET, OPTIONS, cross-preview), and leaves * and other values alone", async () => {
    const binding = await makeBinding();
    const boxB = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "cors-b" }, ctx);
    const privB = await boxB.exposePort!(3000, { private: true }, ctx);
    const tokenB = /-([a-z2-7]{26})\./.exec(privB.url)![1]!;
    const tokenHostB = new URL(privB.url).host;
    const publicHostB = tokenHostB.replace(`-${tokenB}`, "");

    const boxA = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "cors-a" }, ctx);
    const privA = await boxA.exposePort!(4000, { private: true }, ctx);
    const tokenA = /-([a-z2-7]{26})\./.exec(privA.url)![1]!;
    const tokenHostA = new URL(privA.url).host;
    const publicHostA = tokenHostA.replace(`-${tokenA}`, "");

    let nextMode: "reflect" | "wildcard" | "other" | "fixed-public" = "reflect";
    runtime.tcpFetchHandler = (req) => {
      const seenOrigin = req.headers.get("Origin");
      const headers = new Headers({ Vary: "Origin" });
      if (nextMode === "reflect" && seenOrigin) {
        headers.set("Access-Control-Allow-Origin", seenOrigin);
        headers.set("Access-Control-Allow-Credentials", "true");
      } else if (nextMode === "wildcard") {
        headers.set("Access-Control-Allow-Origin", "*");
      } else if (nextMode === "other") {
        headers.set("Access-Control-Allow-Origin", "https://other.example");
      } else if (nextMode === "fixed-public") {
        headers.set("Access-Control-Allow-Origin", `https://${publicHostB}`);
      }
      if (req.method === "OPTIONS") {
        headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        return new Response(null, { headers, status: 204 });
      }
      return Response.json(
        { seenHost: req.headers.get("Host"), seenOrigin },
        { headers }
      );
    };

    // 1. Preflight OPTIONS reflecting same-preview Origin
    const preflight = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: {
          "Access-Control-Request-Method": "POST",
          Origin: `https://${tokenHostB}`,
        },
        method: "OPTIONS",
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(preflight?.status).toBe(204);
    expect(preflight?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${tokenHostB}`
    );
    expect(preflight?.headers.get("Access-Control-Allow-Credentials")).toBe(
      "true"
    );
    expect(state.tcpFetchCalls.at(-1)!.headers.origin).toBe(
      `https://${publicHostB}`
    );

    // 2. GET reflecting same-preview Origin
    const getRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: { Origin: `https://${tokenHostB}` },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(getRes?.status).toBe(200);
    expect(getRes?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${tokenHostB}`
    );
    expect(await getRes?.json()).toEqual({
      seenHost: publicHostB,
      seenOrigin: `https://${publicHostB}`,
    });

    // 3. Cross-preview CORS: private preview A -> private preview B
    const crossRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: { Origin: `https://${tokenHostA}` },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(crossRes?.status).toBe(200);
    expect(crossRes?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${tokenHostA}`
    );
    expect(await crossRes?.json()).toEqual({
      seenHost: publicHostB,
      seenOrigin: `https://${publicHostA}`,
    });

    // 4. Never rewrite `*`
    nextMode = "wildcard";
    const starRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: { Origin: `https://${tokenHostB}` },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(starRes?.headers.get("Access-Control-Allow-Origin")).toBe("*");

    // 5. Never rewrite other origins
    nextMode = "other";
    const otherRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: { Origin: `https://${tokenHostB}` },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(otherRes?.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://other.example"
    );

    // 6. Never rewrite if request sent no Origin or sent an unrelated Origin
    nextMode = "fixed-public";
    const noOriginRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(noOriginRes?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${publicHostB}`
    );
    const evilOriginRes = await handlePreviewRequest(
      new Request(`${privB.url}api/data`, {
        headers: { Origin: "https://evil.example" },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(evilOriginRes?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${publicHostB}`
    );
  });

  it("origin-checking/reflecting app works on WebSocket upgrades through a private subdomain preview", async () => {
    const binding = await makeBinding();
    const box = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "cors-ws" }, ctx);
    const priv = await box.exposePort!(3000, { private: true }, ctx);
    const token = /-([a-z2-7]{26})\./.exec(priv.url)![1]!;
    const tokenHost = new URL(priv.url).host;
    const publicHost = tokenHost.replace(`-${token}`, "");

    // Enforce same-origin WebSocket check inside the container: Origin must match https://${Host}.
    runtime.tcpFetchHandler = (req) => {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return undefined;
      }
      const origin = req.headers.get("Origin");
      const host = req.headers.get("Host");
      if (!origin || origin !== `https://${host}`) {
        return new Response("Forbidden origin", { status: 403 });
      }
      return undefined; // fall through to default echo WebSocketPair
    };

    const res = await handlePreviewRequest(
      new Request(`${priv.url}sock`, {
        headers: {
          Origin: `https://${tokenHost}`,
          "Sec-WebSocket-Origin": `https://${tokenHost}`,
          Upgrade: "websocket",
        },
      }),
      binding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    const ws = (
      res as Response & {
        webSocket?: EventTarget & { accept(): void; send(d: string): void };
      }
    ).webSocket;
    expect(ws).toBeTruthy();
    ws!.accept();
    const echoed = new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("no echo")), 2000);
      ws!.addEventListener("message", (ev) => {
        clearTimeout(t);
        resolve(String((ev as MessageEvent).data));
      });
    });
    ws!.send("hello-cors-ws");
    expect(await echoed).toBe("echo:hello-cors-ws");

    const call = state.tcpFetchCalls.at(-1)!;
    expect(call.headers.host).toBe(publicHost);
    expect(call.headers.origin).toBe(`https://${publicHost}`);
    expect(call.headers["sec-websocket-origin"]).toBe(`https://${publicHost}`);

    // Also verify response-path ACAO rewriting preserves `webSocket` if an upgrade carries ACAO.
    const fakeWs = { accept() {}, send() {} };
    const directBinding = {
      idFromName: (name: string) => name,
      getByName: () => ({
        async validatePortToken() {
          return true;
        },
        async fetch(req: Request) {
          const seenOrigin = req.headers.get("Origin")!;
          return Object.assign(
            new Response(null, {
              headers: { "Access-Control-Allow-Origin": seenOrigin },
              status: 200,
            }),
            { webSocket: fakeWs }
          );
        },
      }),
    };
    const upgradeCors = await handlePreviewRequest(
      new Request(`${priv.url}sock`, {
        headers: { Origin: `https://${tokenHost}`, Upgrade: "websocket" },
      }),
      directBinding,
      { previewDomain: PREVIEW_DOMAIN }
    );
    expect(upgradeCors?.headers.get("Access-Control-Allow-Origin")).toBe(
      `https://${tokenHost}`
    );
    expect((upgradeCors as Response & { webSocket?: unknown }).webSocket).toBe(
      fakeWs
    );
  });
});

describe("review fixes: subdomain preview labels (H2)", () => {
  it("round-trips UUID and mixed-case sandbox ids to the right Durable Object", async () => {
    const binding = await makeBinding();
    const uuid = globalThis.crypto.randomUUID();
    for (const name of [uuid, "MyApp-42", "Ünï_codé"]) {
      const h = await cloudflare({
        binding,
        previewDomain: PREVIEW_DOMAIN,
      }).create({ name }, ctx);
      for (const isPrivate of [false, true]) {
        const p = await h.exposePort!(3000, { private: isPrivate }, ctx);
        const host = new URL(p.url).hostname;
        expect(host.split(".")[0]!.length).toBeLessThanOrEqual(63);
        const res = await handlePreviewRequest(
          new Request(`${p.url}hello`),
          binding,
          { previewDomain: PREVIEW_DOMAIN }
        );
        expect(res?.status, `${name} private=${isPrivate}`).toBe(200);
        expect(await res?.text()).toBe("proxied:3000:/hello");
        expect(state.tcpFetchCalls.at(-1)!.id).toBe(name);
      }
    }
  });

  it("keeps host labels within 63 characters or rejects the id at exposePort", async () => {
    const token = "a".repeat(26);
    for (let len = 1; len <= 48; len++) {
      const id = "x".repeat(len);
      for (const t of [undefined, token]) {
        let label: string | undefined;
        try {
          label = encodePreviewSubdomain(id, 65_535, t);
        } catch (error) {
          expect(error).toMatchObject({ code: "Validation" });
          continue;
        }
        expect(label.length).toBeLessThanOrEqual(63);
        expect(parsePreviewSubdomain(label)).toEqual({
          id,
          port: 65_535,
          ...(t ? { token: t } : {}),
        });
      }
    }
    // A UUID plus the longest port and token still fits.
    expect(
      encodePreviewSubdomain(globalThis.crypto.randomUUID(), 65_535, token)
        .length
    ).toBeLessThanOrEqual(63);

    const binding = await makeBinding();
    const long = "a-sandbox-name-that-is-far-too-long-for-a-label";
    const h = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: long }, ctx);
    await expect(
      h.exposePort!(3000, { private: true }, ctx)
    ).rejects.toMatchObject({ code: "Validation" });
    // Nothing was exposed on the Durable Object before the id was rejected.
    expect(await h.listPorts?.(ctx)).toEqual([]);
  });

  it("is unambiguous between public and private hosts", async () => {
    // Old scheme: public `3000-my-app-cafe` parsed as private (id `my-app`, token `cafe`).
    const binding = await makeBinding();
    const h = await cloudflare({
      binding,
      previewDomain: PREVIEW_DOMAIN,
    }).create({ name: "my-app-cafe" }, ctx);
    const pub = await h.exposePort!(3000, {}, ctx);
    expect(
      parsePreviewSubdomain(new URL(pub.url).hostname.split(".")[0]!)
    ).toEqual({ id: "my-app-cafe", port: 3000 });
    const ok = await handlePreviewRequest(new Request(pub.url), binding, {
      previewDomain: PREVIEW_DOMAIN,
    });
    expect(ok?.status).toBe(200);

    for (const bogus of [
      "3000-my-app-cafe", // legacy shape
      "3000-nbogus-cafe", // token is not a 26-char token
      "03000-n",
      "99999-nmnqwmzq",
      "3000-Nmnqwmzq",
    ]) {
      const res = await handlePreviewRequest(
        new Request(`https://${bogus}.${PREVIEW_DOMAIN}/`),
        binding,
        { previewDomain: PREVIEW_DOMAIN }
      );
      expect(res?.status, bogus).toBe(404);
    }

    // A private port is not reachable via its public (token-less) host.
    const priv = await h.exposePort!(4000, { private: true }, ctx);
    const noToken = `https://${new URL(priv.url).hostname.split(".")[0]!.split("-").slice(0, 2).join("-")}.${PREVIEW_DOMAIN}/`;
    const denied = await handlePreviewRequest(new Request(noToken), binding, {
      previewDomain: PREVIEW_DOMAIN,
    });
    expect(denied?.status).toBe(404);
  });

  it("base32 and labels are canonical and reversible", () => {
    for (const id of ["a", "Ab", "my-app-cafe", "Ünï", "x".repeat(40)]) {
      expect(decodeSandboxLabel(encodeSandboxLabel(id))).toBe(id);
    }
    const bytes = Uint8Array.from([0, 1, 2, 250, 255, 7, 8]);
    expect(fromBase32(toBase32(bytes))).toEqual(bytes);
    expect(fromBase32("b")).toBeUndefined(); // dangling bits
    expect(fromBase32("AB")).toBeUndefined(); // uppercase
    expect(decodeSandboxLabel("n")).toBeUndefined();
    expect(decodeSandboxLabel("xabc")).toBeUndefined();
  });
});

describe("review fixes: egress fails closed (H3), Outbound (M1), runtime policy (M7)", () => {
  it("Outbound blocks, injects, and does not follow redirects", async () => {
    const { Outbound } = await import("./worker.js");
    const rules = toOutboundRules(
      {
        domains: ["api.example.com"],
        inject: [
          {
            domains: ["api.example.com"],
            headers: { Authorization: "Bearer injected" },
          },
        ],
        mode: "allow-list",
      },
      new Map()
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        headers: { location: "https://evil.example/" },
        status: 302,
      })
    );
    try {
      const ep = new Outbound({ props: rules, waitUntil() {} } as never, {});
      const res = await ep.fetch(new Request("https://api.example.com/v1"));
      // The 302 goes back to the container (which re-requests via Outbound).
      expect(res.status).toBe(302);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const sent = fetchSpy.mock.calls[0]![0] as Request;
      expect(sent.redirect).toBe("manual");
      expect(sent.headers.get("Authorization")).toBe("Bearer injected");

      fetchSpy.mockClear();
      const blocked = await ep.fetch(new Request("https://evil.example/x"));
      expect(blocked.status).toBe(520);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("applies setEgressPolicy to a running sandbox and persists it", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({ name: "egress-box" });
    expect(state.intercepts).toEqual([]);

    await sb.network!.setEgressPolicy({
      domains: ["pypi.org"],
      mode: "allow-list",
    });
    expect(state.intercepts.map((i) => i.kind)).toEqual(["http-all", "https"]);
    const cfg = runtime.storageFor("egress-box").get("sbox:config") as {
      egress?: { allowedHosts?: string[]; enableInternet: boolean };
    };
    expect(cfg.egress).toMatchObject({
      allowedHosts: ["pypi.org"],
      enableInternet: true,
    });

    await sb.network!.setEgressPolicy({ mode: "block-all" });
    expect(state.intercepts.map((i) => i.kind)).toEqual([
      "http-all",
      "https",
      "http-all",
      "https",
    ]);
    await sb.destroy();
  });

  it("throws, and persists nothing, when egress cannot be enforced on a running container", async () => {
    runtime.omitOutbound = true;
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({ name: "open-box" });
    expect(state.startCalls[0]!.options).toMatchObject({
      enableInternet: true,
    });

    await expect(
      sb.network!.setEgressPolicy({ mode: "block-all" })
    ).rejects.toThrow(/Outbound/);
    const cfg = runtime.storageFor("open-box").get("sbox:config") as {
      egress?: unknown;
    };
    expect(cfg.egress).toBeUndefined();
    await sb.destroy();
  });

  it("allows block-all at creation without Outbound (no Internet at all) but rejects filtering without it", async () => {
    runtime.omitOutbound = true;
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({
      name: "closed-box",
      network: { mode: "block-all" },
    });
    expect(state.startCalls[0]!.options).toMatchObject({
      enableInternet: false,
    });
    await sb.destroy();

    await expect(
      client.create({
        name: "filtered-box",
        network: { domains: ["pypi.org"], mode: "allow-list" },
      })
    ).rejects.toThrow(/Outbound/);
  });
});

describe("review fixes: fork, snapshot refs, setup, signals (M4, M5, LOW)", () => {
  it("fork() from a connect() handle inherits the persisted egress policy", async () => {
    const binding = await makeBinding();
    const provider = cloudflare({ binding });
    const client = createSandboxClient({ provider, telemetry: false });
    const parent = await client.create({
      env: { KEEP: "yes" },
      name: "fork-parent",
      network: { mode: "block-all" },
    });
    await parent.files.write("/tmp/marker.txt", "parent");

    const connected = await client.connect("fork-parent");
    const [child] = await connected.fork();
    expect(child).toBeTruthy();

    const childStart = state.startCalls.at(-1)!;
    expect(childStart.id).not.toBe("fork-parent");
    expect(childStart.options).toMatchObject({
      containerSnapshot: expect.any(Object),
      enableInternet: false,
      env: { KEEP: "yes" },
    });
    expect(await (await child!.files.read("/tmp/marker.txt")).text()).toBe(
      "parent"
    );
    await child!.destroy();
    await parent.destroy();
  });

  it("fork() also inherits an egress policy changed at runtime", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const parent = await client.create({ name: "fork-runtime" });
    await parent.network!.setEgressPolicy({
      domains: ["pypi.org"],
      mode: "allow-list",
    });
    const [child] = await parent.fork();
    const childCfg = runtime
      .storageFor((await child!.getInfo()).id)
      .get("sbox:config") as { egress?: { allowedHosts?: string[] } };
    expect(childCfg.egress?.allowedHosts).toEqual(["pypi.org"]);
    await child!.destroy();
    await parent.destroy();
  });

  it("validates snapshot refs (UUID id, sha256, dir under snapshotDir)", () => {
    const good = {
      dir: "/workspace/app",
      format: "tar+zstd/1",
      id: globalThis.crypto.randomUUID(),
      sha256: "a".repeat(64),
      size: 10,
    };
    const ref = (rec: unknown) =>
      encodeV1SnapshotRef({ kind: "backup", record: rec as never });

    expect(
      decodeV1SnapshotRef(ref(good), { snapshotDir: "/workspace" })
    ).toEqual({ kind: "backup", record: good });
    expect(decodeV1SnapshotRef("cf1:ct:snap_1")).toEqual({
      id: "snap_1",
      kind: "container",
    });

    const bad: unknown[] = [
      { ...good, id: "../../other" },
      { ...good, id: "not-a-uuid" },
      { ...good, sha256: "zz" },
      { ...good, dir: "/etc" },
      { ...good, dir: "/workspace/../etc" },
      { ...good, dir: "/workspacefoo" },
      { ...good, dir: "relative" },
      { ...good, size: -1 },
      "string",
      null,
      [],
    ];
    for (const rec of bad) {
      expect(
        () => decodeV1SnapshotRef(ref(rec), { snapshotDir: "/workspace" }),
        JSON.stringify(rec)
      ).toThrow(/invalid Cloudflare snapshot ref/);
    }
    expect(() => decodeV1SnapshotRef("cf1:bk:%%%")).toThrow(
      /invalid Cloudflare snapshot ref/
    );
    expect(() => decodeV1SnapshotRef("cf1:ct:../x")).toThrow(
      /invalid Cloudflare snapshot ref/
    );
  });

  it("restores and deletes backups through the configured R2 binding, not a hard-coded one", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({
        backupBucket: "MY_BUCKET",
        binding,
        snapshotDir: "/tmp/app",
      }),
      telemetry: false,
    });
    const sb = await client.create({ name: "bucket-box" });
    await sb.files.write("/tmp/app/a.txt", "x");
    const snap = await sb.snapshots.create();

    // A forged ref pointing outside `snapshotDir` is refused client-side.
    const forged = encodeV1SnapshotRef({
      kind: "backup",
      record: {
        dir: "/etc",
        format: "tar+zstd/1",
        id: globalThis.crypto.randomUUID(),
        sha256: "0".repeat(64),
        size: 1,
      },
    });
    await expect(
      sb.snapshots.restore({ ...snap, id: forged })
    ).rejects.toMatchObject({ code: "Validation" });

    await sb.snapshots.restore(snap);
    await sb.snapshots.delete(snap);
    await sb.destroy();

    // Without a configured bucket a backup ref cannot be restored (no guessed default).
    const noBucket = createSandboxClient({
      provider: cloudflare({ binding, snapshotDir: "/tmp/app" }),
      telemetry: false,
    });
    const sb2 = await noBucket.create({ name: "no-bucket" });
    await expect(sb2.snapshots.restore(snap)).rejects.toThrow(/bucket/i);
    await sb2.destroy();
  });

  it("is single-flight: concurrent first calls share one setup", async () => {
    const binding = await makeBinding();
    // NB: don't `await` the stub; it is a method-proxy (a `then` lookup would hang).
    const stub = binding.getByName("race-box") as unknown as {
      startSandbox(c: unknown): Promise<unknown>;
      stopSandbox(): Promise<void>;
      mkdir(p: string, r: boolean): Promise<void>;
      getSandboxState(): Promise<{ running: boolean }>;
    };
    await stub.startSandbox({
      egress: toOutboundRules({ domains: ["pypi.org"], mode: "allow-list" }),
      enableInternet: true,
    });
    await stub.stopSandbox();
    state.intercepts.length = 0;
    state.startCalls.length = 0;

    // Three concurrent first-use calls on a stopped sandbox: one restart, one
    // egress registration (http-all + https), and none returns before it's up.
    await Promise.all([
      stub.mkdir("/tmp/a", true),
      stub.mkdir("/tmp/b", true),
      stub.mkdir("/tmp/c", true),
    ]);
    expect(state.startCalls).toHaveLength(1);
    expect(state.intercepts.map((i) => i.kind)).toEqual(["http-all", "https"]);
    expect((await stub.getSandboxState()).running).toBe(true);
  });

  it("rejects unknown signals instead of sending SIGTERM", async () => {
    const binding = await makeBinding();
    const client = createSandboxClient({
      provider: cloudflare({ binding }),
      telemetry: false,
    });
    const sb = await client.create({ name: "sig-box" });
    const proc = await sb.commands.spawn("sleep 30");
    await expect(proc.kill("SIGKLL" as never)).rejects.toThrow(/signal/i);
    await proc.kill("SIGKILL");
    await sb.destroy();
  });
});

describe("review fixes: 0.12 dispatch (H4)", () => {
  it("cloudflare() switches to 0.12 capabilities/flags and warns once, naming cloudflareV0()", async () => {
    warn.mockClear();
    resetV0WarningForTesting();
    const binding = await makeBinding();
    const p = cloudflare({ binding });
    expect(p.capabilities).toBe(CLOUDFLARE_CAPS);
    expect(p.flags.previewModel).toBe("subdomain");

    const calls: string[] = [];
    const stub = {
      async exec() {
        return { exitCode: 0, stderr: "", stdout: "" };
      },
      async getState() {
        return { status: "running" };
      },
      async restoreBackup() {},
      async setSleepAfter() {},
      async stop() {},
    } as unknown as V0Sandbox;
    __setLoadedForTesting({
      mod: {
        getSandbox: () => {
          calls.push("getSandbox");
          return stub;
        },
        async *parseSSEStream() {},
      } as unknown as V0Module,
      version: 0,
    });

    expect(p.capabilities).toEqual(CLOUDFLARE_V0_CAPS);
    expect(p.capabilities.codeInterpreter).toBe("native");
    expect(p.capabilities.filesWatch).toBe("native");
    expect(p.flags.previewModel).toBe("tunnel");

    const h = await p.create({ name: "legacy" }, ctx);
    await p.connect("legacy", ctx);
    await p.verify!(ctx);
    expect(calls).toContain("getSandbox");
    expect(h.runCode).toBeTypeOf("function");

    const msgs = warn.mock.calls.map((c) => String(c[0]));
    expect(msgs.filter((m) => m.includes("cloudflareV0()"))).toHaveLength(1);
    expect(msgs[0]).toMatch(/0\.12/);

    // And the sandbox built from it exposes the 0.12 surface.
    const client = createSandboxClient({ provider: p, telemetry: false });
    const sb = await client.connect("legacy");
    expect(sb.capabilities.map.codeInterpreter).toBe("native");
    expect(sb.capabilities.map.filesWatch).toBe("native");
  });

  it("cloudflare() keeps the 1.0 tables when 1.0 is detected", async () => {
    const binding = await makeBinding();
    __setLoadedForTesting({ version: 1 });
    const p = cloudflare({ binding });
    expect(p.capabilities).toBe(CLOUDFLARE_CAPS);
    await p.create({ name: "modern" }, ctx);
    expect(state.startCalls.map((c) => c.id)).toContain("modern");
  });
});
