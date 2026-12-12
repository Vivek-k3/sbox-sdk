/**
 * `sbox-sdk/cloudflare` — adapter for `@cloudflare/sandbox` **1.0.x** (with
 * backwards-compatible detection for `@cloudflare/sandbox` **0.12.x** until
 * the next minor release).
 *
 * Cloudflare sandboxes run inside a Worker against a Durable Object /
 * Container binding (`this.ctx.container`), so the factory takes your
 * `env.Sandbox` Durable Object namespace binding, and `create()` is
 * get-or-create by name (`id` is the Durable Object name).
 *
 * Usage (inside a Cloudflare Worker):
 * ```ts
 * import { createSandboxClient } from "sbox-sdk";
 * import { cloudflare, handlePreviewRequest } from "sbox-sdk/cloudflare";
 *
 * export {
 *   Sandbox,
 *   Outbound,
 *   DirectoryBackupGateway,
 * } from "sbox-sdk/cloudflare/worker";
 *
 * export default {
 *   async fetch(request: Request, env: Env) {
 *     const preview = await handlePreviewRequest(request, env.Sandbox);
 *     if (preview) return preview;
 *
 *     const client = createSandboxClient({
 *       provider: cloudflare({
 *         binding: env.Sandbox,
 *         previewOrigin: new URL(request.url).origin,
 *       }),
 *     });
 *     const sandbox = await client.create({ name: "session-42" });
 *     const res = await sandbox.commands.run("uname -a");
 *     return Response.json(res);
 *   },
 * };
 * ```
 */
import {
  AsyncQueue,
  defineProvider,
  NotSupportedError,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DirEntry,
  DriverExec,
  DriverHandle,
  DriverProcess,
  DriverPty,
  EgressPolicy,
  ExecOptions,
  FileBody,
  FileInfo,
  OutputEvent,
  Preview,
  ProcessInfo,
  PtyOptions,
  ResolvedSandboxSpec,
  ResourceSpec,
  SandboxInfo,
  SnapshotOptions,
  SnapshotRef,
} from "../adapter/index.js";
import {
  buildV1Preview,
  cfErr,
  clampInactivityMs,
  decodeV1SnapshotRef,
  DEFAULT_PREVIEW_PREFIX,
  DEFAULT_SNAPSHOT_DIR,
  encodeV1SnapshotRef,
  evaluateOutboundRequest,
  mapCloudflareError,
  mapCloudflareState,
  pickContainerLabels,
  PROVIDER,
  toOutboundRules,
  wrapCFError,
} from "./shared.js";
import type {
  ContainerInstance,
  ExecStreamEvent,
  SandboxStartConfig,
  SandboxStub1,
  StoredOutboundRule,
} from "./shared.js";
import {
  applyEgressV0,
  CLOUDFLARE_V0_CAPS,
  createV0Driver,
  decodeBackupRef,
  encodeBackupRef,
  warnV0Deprecated,
} from "./v0.js";
import type {
  CloudflareV0Caps,
  V0Module,
  V0Sandbox,
  V0SandboxOptions,
} from "./v0.js";

export {
  applyEgressV0 as applyEgress,
  CLOUDFLARE_V0_CAPS,
  decodeBackupRef,
  encodeBackupRef,
  evaluateOutboundRequest,
  mapCloudflareError,
  mapCloudflareState,
  toOutboundRules,
};
export type { CloudflareV0Caps, ContainerInstance, StoredOutboundRule };

/** Minimal structural type for a Cloudflare Worker Durable Object namespace binding. */
export interface SandboxBinding {
  idFromName(name: string): unknown;
  get?(id: unknown): unknown;
  getByName?(name: string): unknown;
}

export type CloudflareRaw = SandboxStub1 | V0Sandbox;

export interface CloudflareOptions {
  /** The Durable Object namespace binding for your exported `Sandbox` class (`env.Sandbox`). */
  binding: SandboxBinding;

  // ---- 1.0 options ----
  /**
   * Default container image for `container.start()` (e.g. an image key in
   * `containers.images` like `"sandbox"`, or `"cloudflare/debian-trixie"`).
   * Defaults to `"sandbox"` if configured, the first configured image, or
   * `"cloudflare/debian-trixie"`.
   */
  image?: string;
  /**
   * Default Container instance size (`"lite"`, `"basic"`, `"standard-1"`..`"standard-4"`,
   * or `{ vcpu, memoryMib, diskMb }`). Overridden by `spec.size` / `spec.resources`.
   */
  instance?: ContainerInstance;
  /**
   * Allow outbound Internet access by default when `spec.network` is unset.
   * Defaults to `true` (matching 0.12 and other sbox-sdk adapters). Set `false`
   * to lock down containers unless an egress policy opens hosts.
   */
  enableInternet?: boolean;
  /**
   * Worker origin (e.g. `new URL(request.url).origin`) used to build preview
   * URLs (`<origin>/__sbox/preview/<id>/<port>/`) routed through
   * `handlePreviewRequest()`.
   */
  previewOrigin?: string;
  /**
   * Custom wildcard preview domain (e.g. `"previews.example.com"`) used to
   * build origin-isolated preview URLs (`https://<port>-<label>-<token>.<domain>/`)
   * routed through `handlePreviewRequest()`. Takes precedence over `previewOrigin`.
   */
  previewDomain?: string;
  /**
   * R2 bucket binding name in the Worker `env` (e.g. `"BACKUP_BUCKET"`) for
   * `@cloudflare/sandbox` `DirectoryBackup`. When omitted, `snapshots` use
   * native `container.snapshotContainer()` (no R2 bucket needed).
   */
  backupBucket?: string;
  /** Optional R2 key prefix for `DirectoryBackup` objects (ends with `/` if non-empty). */
  backupPrefix?: string;
  /** Directory `snapshot()` backs up when `backupBucket` is set. Default `"/workspace"`. */
  snapshotDir?: string;

  // ---- 0.12 legacy options (deprecated; used when @cloudflare/sandbox 0.12 is installed) ----
  /** @deprecated 0.12 only: options passed to `getSandbox()`. */
  sandboxOptions?: V0SandboxOptions;
  /** @deprecated 0.12 only: open named tunnels via `sandbox.tunnels`. */
  namedTunnels?: boolean;
  /** @deprecated 0.12 only: seconds before a 0.12 backup expires. */
  snapshotTtlSeconds?: number;
  /** @deprecated 0.12 only: store 0.12 backups via local R2 binding. */
  localBackups?: boolean;
  /** @deprecated 0.12 only, ignored. */
  hostname?: string;
}

export const CLOUDFLARE_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "emulated",
  gpu: "unsupported",
  killProcess: "native",
  // Durable Objects are not enumerable.
  list: "unsupported",
  metrics: "unsupported",
  pause: "unsupported",
  privatePreview: "native",
  proxiedFetch: "native",
  pty: "native",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "native",
  streaming: "native",
  templateBuild: "unsupported",
  // `S3Mount` mounts an existing bucket; there is no create/list/delete.
  volumes: "unsupported",
} as const satisfies CapabilityMap;

export type CloudflareCaps = typeof CLOUDFLARE_CAPS;

const CLOUDFLARE_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: false,
  preservesMemoryOnPause: false,
  previewBrowserAuth: true,
  previewModel: "subdomain",
  resumeChangesId: false,
  stdinNative: true,
  idempotency: "exact", // Durable Object id is derived from the key/name
  limits: {
    idleTimeoutStepMs: 1,
    maxLabelKeyLength: 16,
    maxLabelValueLength: 64,
    maxLabels: 10,
  },
  sizes: {
    large: { diskMB: 16_000, memoryMB: 8192, vcpus: 2 },
    medium: { diskMB: 8000, memoryMB: 4096, vcpus: 0.5 },
    small: { diskMB: 4000, memoryMB: 1024, vcpus: 0.25 },
    xlarge: { diskMB: 20_000, memoryMB: 12_288, vcpus: 4 },
  },
  specSupport: {
    diskMB: "exact",
    gpu: "rejected",
    idleTimeoutMs: "exact",
    maxAgeMs: "approximate",
    memoryMB: "exact",
    shmMB: "ignored",
    vcpus: "exact",
  },
};

type LoadedCF =
  | { version: 0; mod: V0Module }
  | { version: 1; mod: typeof import("@cloudflare/sandbox") };

let cachedLoad: LoadedCF | null = null;
async function loadCF(): Promise<LoadedCF> {
  if (cachedLoad) {
    return cachedLoad;
  }
  const mod = (await import("@cloudflare/sandbox")) as Record<string, unknown>;
  cachedLoad =
    Object.hasOwn(mod, "getSandbox") && typeof mod.getSandbox === "function"
      ? { mod: mod as unknown as V0Module, version: 0 }
      : {
          mod: mod as unknown as typeof import("@cloudflare/sandbox"),
          version: 1,
        };
  return cachedLoad;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function getDOStub(binding: unknown, id: string): SandboxStub1 {
  const ns = binding as {
    getByName?: (name: string) => SandboxStub1;
    idFromName?: (name: string) => unknown;
    get?: (doId: unknown) => SandboxStub1;
  } | null;
  if (ns && typeof ns === "object") {
    if (typeof ns.getByName === "function") {
      return ns.getByName(id);
    }
    if (typeof ns.idFromName === "function" && typeof ns.get === "function") {
      return ns.get(ns.idFromName(id));
    }
  }
  throw cfErr(
    "Unauthorized",
    "`binding` is not a Durable Object namespace (pass env.Sandbox)"
  );
}

function assertValidBinding(binding: unknown): void {
  const ns = binding as {
    idFromName?: unknown;
    getByName?: unknown;
    get?: unknown;
  } | null;
  const ok =
    !!ns &&
    typeof ns === "object" &&
    (typeof ns.getByName === "function" ||
      (typeof ns.idFromName === "function" && typeof ns.get === "function"));
  if (!ok) {
    throw cfErr(
      "Unauthorized",
      "`binding` is not a Durable Object namespace (pass env.Sandbox)"
    );
  }
}

function joinPosix(dir: string, name: string): string {
  const clean = dir.replace(/\/+$/, "");
  return clean === "" ? `/${name}` : `${clean}/${name}`;
}

function resourcesToInstance(
  resources: ResourceSpec | undefined,
  fallback?: ContainerInstance
): ContainerInstance | undefined {
  if (
    !resources ||
    (resources.vcpus === undefined &&
      resources.memoryMB === undefined &&
      resources.diskMB === undefined)
  ) {
    return fallback;
  }
  const vcpu = resources.vcpus ?? 0.5;
  const memoryMib = Math.round(resources.memoryMB ?? 1024);
  const diskMb = Math.round(resources.diskMB ?? 4000);
  if (vcpu === 0.0625 && memoryMib === 256 && diskMb === 2000) {
    return "lite";
  }
  if (vcpu === 0.25 && memoryMib === 1024 && diskMb === 4000) {
    return "basic";
  }
  if (vcpu === 0.5 && memoryMib === 4096 && diskMb === 8000) {
    return "standard-1";
  }
  if (vcpu === 1 && memoryMib === 6144 && diskMb === 12_000) {
    return "standard-2";
  }
  if (vcpu === 2 && memoryMib === 8192 && diskMb === 16_000) {
    return "standard-3";
  }
  if (vcpu === 4 && memoryMib === 12_288 && diskMb === 20_000) {
    return "standard-4";
  }
  if (vcpu < 0.0625 || memoryMib < 256 || diskMb < 2000) {
    throw cfErr(
      "Validation",
      `Cloudflare container minimum resources are 0.0625 vCPU, 256 MiB memory, 2000 MB disk (got ${vcpu} vCPU, ${memoryMib} MiB, ${diskMb} MB)`
    );
  }
  return { diskMb, memoryMib, vcpu };
}

/** Decode a framed NDJSON command stream from `Sandbox.startCommand` / `connectCommand`. */
function decodeCommandStream(
  stream: ReadableStream<Uint8Array>,
  queue: AsyncQueue<OutputEvent>
): void {
  void (async () => {
    const reader = stream.getReader();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          const tail = dec.decode();
          if (tail) {
            buf += tail;
          }
          break;
        }
        buf += dec.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) {
            const ev = JSON.parse(line) as ExecStreamEvent;
            if (ev.t === "o") {
              queue.push({ data: ev.d, type: "stdout" });
            } else if (ev.t === "e") {
              queue.push({ data: ev.d, type: "stderr" });
            } else if (ev.t === "x") {
              queue.push({ exitCode: ev.c, type: "exit" });
              queue.close();
              return;
            } else if (ev.t === "to") {
              queue.fail(
                new SandboxError(
                  "Timeout",
                  `command timed out after ${ev.ms}ms`,
                  { provider: PROVIDER, timedOut: true }
                )
              );
              return;
            } else if (ev.t === "err") {
              throw cfErr("Provider", ev.m);
            }
          }
          nl = buf.indexOf("\n");
        }
      }
      if (buf.trim()) {
        const ev = JSON.parse(buf) as ExecStreamEvent;
        if (ev.t === "x") {
          queue.push({ exitCode: ev.c, type: "exit" });
          queue.close();
          return;
        }
        if (ev.t === "to") {
          queue.fail(
            new SandboxError("Timeout", `command timed out after ${ev.ms}ms`, {
              provider: PROVIDER,
              timedOut: true,
            })
          );
          return;
        }
        if (ev.t === "err") {
          throw cfErr("Provider", ev.m);
        }
      }
      queue.close();
    } catch (error) {
      queue.fail(wrapCFError(error));
    } finally {
      reader.releaseLock();
    }
  })();
}

interface WorkersWebSocket extends WebSocket {
  accept(): void;
}
type UpgradeResponse = Response & { webSocket?: WorkersWebSocket | null };

async function openPtyV1(
  stub: SandboxStub1,
  o: PtyOptions,
  reconnectId?: string
): Promise<DriverPty> {
  const url = new URL("http://sandbox/__sbox/pty");
  if (reconnectId) {
    url.searchParams.set("id", reconnectId);
  } else {
    if (o.cols) {
      url.searchParams.set("cols", String(o.cols));
    }
    if (o.rows) {
      url.searchParams.set("rows", String(o.rows));
    }
    if (o.cwd) {
      url.searchParams.set("cwd", o.cwd);
    }
    if (o.cmd) {
      url.searchParams.set("cmd", o.cmd);
    }
    if (o.env) {
      url.searchParams.set("env", JSON.stringify(o.env));
    }
  }
  const res = (await stub.fetch(
    new Request(url.toString(), { headers: { Upgrade: "websocket" } })
  )) as UpgradeResponse;
  const ws = res.webSocket;
  if (!ws) {
    throw cfErr(
      res.status === 404 ? "NotFound" : "Provider",
      `PTY WebSocket upgrade failed (HTTP ${res.status})`
    );
  }
  ws.accept();
  const ptyId =
    reconnectId ??
    res.headers.get("X-Sbox-Pty-Id") ??
    globalThis.crypto.randomUUID();

  const out = new AsyncQueue<Uint8Array>();
  let exitCode: number | undefined;
  let killed = false;
  let resolveExit!: (n: number) => void;
  const exited = new Promise<number>((r) => {
    resolveExit = r;
  });
  const finish = (code: number) => {
    if (exitCode === undefined) {
      exitCode = code;
      out.close();
      resolveExit(code);
    }
  };

  ws.addEventListener("message", (ev: MessageEvent) => {
    const { data } = ev;
    if (data instanceof ArrayBuffer) {
      out.push(new Uint8Array(data));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      out.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      return;
    }
    if (typeof data === "string") {
      try {
        const msg = JSON.parse(data) as { type?: string; code?: unknown };
        if (msg.type === "exit") {
          finish(typeof msg.code === "number" ? msg.code : 1);
        }
      } catch {
        out.push(enc.encode(data));
      }
    }
  });
  ws.addEventListener("close", () => finish(killed ? 130 : 1));

  return {
    id: ptyId,
    async kill() {
      killed = true;
      try {
        ws.send(JSON.stringify({ type: "kill" }));
      } catch {
        // socket may already be closed
      }
      ws.close();
      finish(130);
    },
    output: { [Symbol.asyncIterator]: () => out.iterator() },
    async resize(cols: number, rows: number) {
      ws.send(JSON.stringify({ cols, rows, type: "resize" }));
    },
    wait: () => exited,
    async write(data: Uint8Array) {
      ws.send(new Uint8Array(data));
    },
  };
}

/**
 * Route incoming Worker preview requests (either `<origin>/__sbox/preview/<id>/<port>/...`
 * or `<port>-<label>-<token>.<previewDomain>/...`) to the matching Sandbox Durable Object.
 * Returns `undefined` when the request does not match a preview route.
 */
export async function handlePreviewRequest(
  request: Request,
  binding: SandboxBinding,
  options: { previewDomain?: string; pathPrefix?: string } = {}
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (options.previewDomain) {
    const domain = options.previewDomain.replace(/^\.+/, "").toLowerCase();
    const host = url.hostname.toLowerCase();
    if (host.endsWith(`.${domain}`)) {
      const sub = host.slice(0, -(domain.length + 1));
      const priv = /^(\d{1,5})-([a-z0-9-]+)-([a-f0-9]+)$/.exec(sub);
      const pub = priv ? null : /^(\d{1,5})-([a-z0-9-]+)$/.exec(sub);
      const match = priv ?? pub;
      if (!match) {
        return new Response("Not found", { status: 404 });
      }
      const port = Number(match[1]);
      const id = match[2]!;
      const token = priv ? priv[3] : undefined;
      const stub = getDOStub(binding, id);
      if (!(await stub.validatePortToken(port, token))) {
        return new Response("Not found", { status: 404 });
      }
      const headers = new Headers(request.headers);
      headers.set("X-Sbox-Port", String(port));
      return stub.fetch(new Request(request, { headers }));
    }
  }

  const prefix = options.pathPrefix ?? DEFAULT_PREVIEW_PREFIX;
  if (url.pathname.startsWith(prefix)) {
    const rest = url.pathname.slice(prefix.length);
    const slash1 = rest.indexOf("/");
    if (slash1 === -1) {
      return new Response("Not found", { status: 404 });
    }
    const id = decodeURIComponent(rest.slice(0, slash1));
    const afterId = rest.slice(slash1 + 1);
    const slash2 = afterId.indexOf("/");
    const portStr = slash2 === -1 ? afterId : afterId.slice(0, slash2);
    const targetPath = slash2 === -1 ? "/" : afterId.slice(slash2);
    const port = Number(portStr);
    if (!id || !Number.isInteger(port) || port < 1 || port > 65_535) {
      return new Response("Not found", { status: 404 });
    }
    const token =
      url.searchParams.get("token") ??
      request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ??
      undefined;
    const stub = getDOStub(binding, id);
    if (!(await stub.validatePortToken(port, token))) {
      return new Response("Not found", { status: 404 });
    }
    const targetUrl = new URL(request.url);
    targetUrl.pathname = targetPath;
    targetUrl.searchParams.delete("token");
    const headers = new Headers(request.headers);
    headers.set("X-Sbox-Port", String(port));
    return stub.fetch(
      new Request(targetUrl.toString(), { ...request, headers })
    );
  }

  return undefined;
}

function createV1Driver(opts: CloudflareOptions) {
  const snapshotDir = opts.snapshotDir ?? DEFAULT_SNAPSHOT_DIR;
  const backupStorage = opts.backupBucket
    ? {
        binding: opts.backupBucket,
        ...(opts.backupPrefix ? { prefix: opts.backupPrefix } : {}),
      }
    : undefined;

  const makeHandle = (
    stub: SandboxStub1,
    id: string,
    metadata: Record<string, string> = {},
    startConfig?: SandboxStartConfig,
    secretValues: ReadonlyMap<string, string> = new Map()
  ): DriverHandle<SandboxStub1> => {
    const runCommand = async (
      cmd: string,
      o: ExecOptions,
      openStdin: boolean
    ): Promise<{ id: string; pid: number; queue: AsyncQueue<OutputEvent> }> => {
      const stdinBytes =
        typeof o.stdin === "string"
          ? enc.encode(o.stdin)
          : o.stdin instanceof Uint8Array
            ? o.stdin
            : undefined;
      const started = await stub.startCommand(cmd, {
        ...(o.cwd ? { cwd: o.cwd } : {}),
        ...(o.env ? { env: o.env } : {}),
        ...(o.user ? { user: o.user } : {}),
        ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
        ...(stdinBytes === undefined ? {} : { stdin: stdinBytes }),
        ...(openStdin ? { openStdin: true } : {}),
      });
      const queue = new AsyncQueue<OutputEvent>();
      decodeCommandStream(started.stream, queue);
      return { id: started.id, pid: started.pid, queue };
    };

    const asProcess = (
      procId: string,
      _pidNum: number,
      queue: AsyncQueue<OutputEvent>
    ): DriverProcess => ({
      closeStdin: () => stub.closeCommandStdin(procId),
      id: procId,
      async kill(signal?: string) {
        await stub.killCommand(procId, signal);
      },
      pid: Promise.resolve(procId),
      writeStdin: (data: Uint8Array) => stub.writeCommandStdin(procId, data),
      [Symbol.asyncIterator]: () => queue.iterator(),
    });

    return {
      async connectProcess(processId: string): Promise<DriverProcess> {
        const conn = await stub.connectCommand(processId);
        const queue = new AsyncQueue<OutputEvent>();
        decodeCommandStream(conn.stream, queue);
        return asProcess(conn.id, conn.pid, queue);
      },

      connectPty(ptyId: string): Promise<DriverPty> {
        return openPtyV1(stub, {}, ptyId);
      },

      createPty(o: PtyOptions): Promise<DriverPty> {
        return openPtyV1(stub, o);
      },

      async deleteSnapshot(ref: string): Promise<void> {
        const decoded = decodeV1SnapshotRef(ref);
        if (decoded.kind !== "backup") {
          throw new NotSupportedError(
            PROVIDER,
            "snapshots.delete (native Container snapshots expire automatically after 30 days)"
          );
        }
        await stub.deleteSnapshot(decoded.record);
      },

      async destroy(): Promise<void> {
        await stub.destroySandbox();
      },

      download(path: string): Promise<ReadableStream<Uint8Array>> {
        return stub.downloadFile(path);
      },

      exec(cmd: string, o: ExecOptions): DriverExec {
        const started = runCommand(cmd, o, false);
        started.catch(() => {});
        o.signal?.addEventListener(
          "abort",
          () => {
            void started
              .then((p) => stub.killCommand(p.id, "SIGKILL"))
              .catch(() => {});
          },
          { once: true }
        );
        return {
          async kill(signal?: string) {
            const p = await started;
            await stub.killCommand(p.id, signal);
          },
          pid: started.then((p) => String(p.pid)).catch(() => ""),
          async *[Symbol.asyncIterator]() {
            let queue: AsyncQueue<OutputEvent>;
            try {
              ({ queue } = await started);
            } catch (error) {
              throw wrapCFError(error);
            }
            yield* queue.iterator();
          },
        };
      },

      async exposePort(
        port: number,
        eopts: { private?: boolean }
      ): Promise<Preview> {
        const isPrivate = Boolean(eopts.private);
        buildV1Preview({
          id,
          isPrivate,
          port,
          previewDomain: opts.previewDomain,
          previewOrigin: opts.previewOrigin,
          token: "probe",
        });
        const rec = await stub.exposePort(port, isPrivate);
        return buildV1Preview({
          id,
          isPrivate: rec.private,
          port: rec.port,
          previewDomain: opts.previewDomain,
          previewOrigin: opts.previewOrigin,
          token: rec.token,
        });
      },

      async fork(count: number): Promise<DriverHandle<SandboxStub1>[]> {
        const snap = await stub.createSnapshot({});
        if (snap.kind !== "container") {
          throw cfErr("Provider", "fork requires a Container snapshot");
        }
        const created: DriverHandle<SandboxStub1>[] = [];
        try {
          for (let i = 0; i < count; i++) {
            const childId = globalThis.crypto.randomUUID();
            const childStub = getDOStub(opts.binding, childId);
            await childStub.startSandbox({
              ...startConfig,
              containerSnapshotId: snap.snapshot.id,
            });
            created.push(
              makeHandle(
                childStub,
                childId,
                metadata,
                startConfig,
                secretValues
              )
            );
          }
          return created;
        } catch (error) {
          await Promise.allSettled(
            created.map((c) => c.destroy({} as CallContext))
          );
          throw error;
        }
      },

      async getInfo(): Promise<SandboxInfo> {
        const state = await stub.getSandboxState();
        return {
          id,
          metadata: state.metadata ?? metadata,
          name: id,
          provider: PROVIDER,
          raw: state,
          state: mapCloudflareState(state),
        };
      },

      id,

      async killProcess(processId: string, signal: string | undefined) {
        await stub.killCommand(processId, signal);
      },

      async listDir(path: string): Promise<DirEntry[]> {
        const entries = await stub.listDir(path);
        return entries.map((e) => ({
          name: e.name,
          path: joinPosix(path, e.name),
          type: e.type,
        }));
      },

      async listPorts(): Promise<Preview[]> {
        const ports = await stub.listPorts();
        return ports.map((rec) =>
          buildV1Preview({
            id,
            isPrivate: rec.private,
            port: rec.port,
            previewDomain: opts.previewDomain,
            previewOrigin: opts.previewOrigin,
            token: rec.token,
          })
        );
      },

      async listProcesses(): Promise<ProcessInfo[]> {
        return (await stub.listCommands()).map((p) => ({
          cmd: p.cmd,
          id: p.id,
        }));
      },

      mkdir(path: string, recursive: boolean): Promise<void> {
        return stub.mkdir(path, recursive);
      },

      name: id,

      proxyFetch(
        port: number,
        path: string | undefined,
        init: RequestInit | undefined
      ): Promise<Response> {
        const headers = new Headers(init?.headers);
        headers.set("X-Sbox-Port", String(port));
        const target = `http://sandbox${path ?? "/"}`;
        return stub.fetch(new Request(target, { ...init, headers }));
      },

      raw: stub,

      readFile(path: string): Promise<Uint8Array> {
        return stub.readFile(path);
      },

      remove(path: string, recursive: boolean): Promise<void> {
        return stub.remove(path, recursive);
      },

      rename(from: string, to: string): Promise<void> {
        return stub.rename(from, to);
      },

      restoreSnapshot(ref: string): Promise<void> {
        return stub.restoreSnapshot(decodeV1SnapshotRef(ref));
      },

      resume(): Promise<void> {
        return stub.resumeSandbox();
      },

      setEgressPolicy(policy: EgressPolicy): Promise<void> {
        return stub.setSandboxEgress(
          toOutboundRules(policy, secretValues, true)
        );
      },

      setTimeout(ttlMs: number): Promise<void> {
        return stub.setSandboxTimeout(clampInactivityMs(ttlMs));
      },

      async snapshot(o: SnapshotOptions): Promise<SnapshotRef> {
        const payload = await stub.createSnapshot({
          ...(backupStorage ? { backupStorage, dir: snapshotDir } : {}),
          ...(o.name ? { name: o.name } : {}),
        });
        return {
          createdAt: new Date(),
          id: encodeV1SnapshotRef(payload),
          includesMemory: false,
          provider: PROVIDER,
          raw: payload,
          ...(o.name ? { name: o.name } : {}),
        };
      },

      async spawn(cmd: string, o: ExecOptions): Promise<DriverProcess> {
        const started = await runCommand(cmd, o, true);
        return asProcess(started.id, started.pid, started.queue);
      },

      async stat(path: string): Promise<FileInfo> {
        const s = await stub.stat(path);
        return {
          mtime: new Date(s.mtimeMs),
          path,
          size: s.size,
          type: s.type,
        };
      },

      stop(): Promise<void> {
        return stub.stopSandbox();
      },

      unexposePort(port: number): Promise<void> {
        return stub.unexposePort(port);
      },

      async upload(path: string, data: FileBody): Promise<void> {
        if (data instanceof ReadableStream) {
          await stub.uploadFile(path, data);
          return;
        }
        const bytes = typeof data === "string" ? enc.encode(data) : data;
        await stub.writeFile(path, bytes);
      },

      writeFile(path: string, data: Uint8Array): Promise<void> {
        return stub.writeFile(path, data);
      },
    };
  };

  const prepare = async (
    spec: ResolvedSandboxSpec,
    id: string,
    restore: boolean
  ): Promise<DriverHandle<SandboxStub1>> => {
    if (spec.region) {
      throw cfErr(
        "Validation",
        "Cloudflare places containers itself; `region` is not supported"
      );
    }
    if (spec.volumes?.length) {
      throw cfErr(
        "Validation",
        "Cloudflare 1.0 has no volumes; mount an S3/R2 bucket with `@cloudflare/sandbox` S3Mount"
      );
    }
    if (spec.resources?.gpu || spec.resources?.gpuCount) {
      throw cfErr("Validation", "Cloudflare containers have no GPUs");
    }

    const env: Record<string, string> = { ...spec.env };
    const secretValues = new Map<string, string>();
    for (const sec of spec.secrets ?? []) {
      if (sec.mode === "egress") {
        if (sec.value !== undefined) {
          secretValues.set(sec.name, sec.value);
        }
        continue;
      }
      if (sec.value === undefined) {
        throw cfErr(
          "Validation",
          `secret '${sec.name}' needs a value: Cloudflare has no secret vault`
        );
      }
      env[sec.envVar ?? sec.name] = sec.value;
    }

    const lc = spec.lifecycle;
    const idle = lc?.idleTimeoutMs ?? lc?.maxAgeMs ?? spec.ttlMs;
    const metadata = spec.metadata ?? {};
    const labels = pickContainerLabels(metadata);
    const instance = resourcesToInstance(spec.resources, opts.instance);
    const egress = spec.network
      ? toOutboundRules(spec.network, secretValues, true)
      : undefined;

    const decodedSnap =
      restore && spec.fromSnapshot
        ? decodeV1SnapshotRef(spec.fromSnapshot)
        : undefined;

    const startConfig: SandboxStartConfig = {
      ...(opts.image ? { image: opts.image } : {}),
      ...(spec.template ? { template: spec.template } : {}),
      ...(instance ? { instance } : {}),
      enableInternet: egress
        ? egress.enableInternet
        : (opts.enableInternet ?? true),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(labels ? { labels } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...(idle === undefined
        ? {}
        : { inactivityTimeoutMs: clampInactivityMs(idle) }),
      ...(decodedSnap?.kind === "container"
        ? { containerSnapshotId: decodedSnap.id }
        : {}),
      ...(egress ? { egress } : {}),
      ...(backupStorage ? { backupStorage } : {}),
    };

    const stub = getDOStub(opts.binding, id);
    await stub.startSandbox(startConfig);
    if (decodedSnap?.kind === "backup") {
      await stub.restoreSnapshot(decodedSnap);
    }
    return makeHandle(stub, id, metadata, startConfig, secretValues);
  };

  return {
    connect(id: string): DriverHandle<SandboxStub1> {
      return makeHandle(getDOStub(opts.binding, id), id);
    },
    create(spec: ResolvedSandboxSpec, ctx: CallContext) {
      const id =
        spec.name ?? ctx.idempotencyKey ?? globalThis.crypto.randomUUID();
      return prepare(spec, id, true);
    },
    async getOrCreate(spec: ResolvedSandboxSpec & { name: string }) {
      const stub = getDOStub(opts.binding, spec.name);
      const state = await stub.getSandboxState();
      return prepare(spec, spec.name, mapCloudflareState(state) !== "running");
    },
  };
}

/**
 * Cloudflare Sandbox provider (`@cloudflare/sandbox` 1.0 primary, with automatic
 * fallback to 0.12 when `@cloudflare/sandbox@0.12` is installed).
 */
export const cloudflare = defineProvider<
  CloudflareCaps,
  CloudflareRaw,
  CloudflareOptions
>((opts) => {
  const v1 = createV1Driver(opts);

  const dispatch = async () => {
    const loaded = await loadCF();
    if (loaded.version === 0) {
      warnV0Deprecated();
      return createV0Driver(opts, loaded.mod);
    }
    return v1;
  };

  return {
    capabilities: CLOUDFLARE_CAPS,

    async connect(id: string): Promise<DriverHandle<CloudflareRaw>> {
      const d = await dispatch();
      return d.connect(id, { attempt: 1, fetch: globalThis.fetch });
    },

    async create(
      spec: ResolvedSandboxSpec,
      ctx: CallContext
    ): Promise<DriverHandle<CloudflareRaw>> {
      const d = await dispatch();
      return d.create(spec, ctx);
    },

    flags: CLOUDFLARE_FLAGS,

    async getOrCreate(
      spec: ResolvedSandboxSpec & { name: string },
      ctx: CallContext
    ): Promise<DriverHandle<CloudflareRaw>> {
      const d = await dispatch();
      return d.getOrCreate!(spec, ctx);
    },

    mapError: mapCloudflareError,
    name: PROVIDER,

    async verify(): Promise<{ account?: string } | undefined> {
      const loaded = await loadCF();
      if (loaded.version === 0) {
        warnV0Deprecated();
      }
      assertValidBinding(opts.binding);
      return undefined;
    },
  };
});

/**
 * Explicit `@cloudflare/sandbox` 0.12.x factory with 0.12 capability types
 * (`codeInterpreter`, `statefulKernel`, `filesWatch`).
 *
 * @deprecated Targets `@cloudflare/sandbox` 0.12.x, which gets bug/security
 * fixes only until 2026-12-31. Migrate to `@cloudflare/sandbox` 1.0 and
 * `cloudflare()`.
 */
export const cloudflareV0 = defineProvider<
  CloudflareV0Caps,
  V0Sandbox,
  CloudflareOptions
>((opts) => {
  warnV0Deprecated();

  const loadV0 = async (): Promise<V0Module> => {
    const loaded = await loadCF();
    if (loaded.version !== 0) {
      throw cfErr(
        "Validation",
        "`cloudflareV0()` requires `@cloudflare/sandbox` 0.12.x; `@cloudflare/sandbox` 1.0 is installed — use `cloudflare()` instead"
      );
    }
    return loaded.mod;
  };

  return {
    capabilities: CLOUDFLARE_V0_CAPS,

    async connect(id: string): Promise<DriverHandle<V0Sandbox>> {
      const mod = await loadV0();
      return createV0Driver(opts, mod).connect(id, {
        attempt: 1,
        fetch: globalThis.fetch,
      });
    },

    async create(
      spec: ResolvedSandboxSpec,
      ctx: CallContext
    ): Promise<DriverHandle<V0Sandbox>> {
      const mod = await loadV0();
      return createV0Driver(opts, mod).create(spec, ctx);
    },

    flags: {
      exitCodeNative: true,
      idempotency: "exact",
      limits: { idleTimeoutStepMs: 1000, maxAgeStepMs: 1000 },
      perCommandEnvCwd: true,
      preservesDiskOnStop: false,
      preservesMemoryOnPause: false,
      previewBrowserAuth: false,
      previewModel: "tunnel",
      specSupport: {
        diskMB: "ignored",
        gpu: "rejected",
        idleTimeoutMs: "approximate",
        maxAgeMs: "approximate",
        memoryMB: "ignored",
        shmMB: "ignored",
        vcpus: "ignored",
      },
    },

    async getOrCreate(
      spec: ResolvedSandboxSpec & { name: string },
      ctx: CallContext
    ): Promise<DriverHandle<V0Sandbox>> {
      const mod = await loadV0();
      return createV0Driver(opts, mod).getOrCreate!(spec, ctx);
    },

    mapError: mapCloudflareError,
    name: PROVIDER,

    async verify(): Promise<{ account?: string } | undefined> {
      await loadV0();
      assertValidBinding(opts.binding);
      return undefined;
    },
  };
});
