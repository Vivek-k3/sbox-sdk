/**
 * Legacy `@cloudflare/sandbox` 0.12.x compatibility driver.
 * @deprecated Targets `@cloudflare/sandbox` 0.12.x, which gets bug/security fixes
 * only until 2026-12-31. Kept for existing 0.12 users until the next minor release.
 */
import {
  AsyncQueue,
  base64ToBytes,
  bytesToBase64,
  NotSupportedError,
  SandboxError,
  shellQuote,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  CodeExecution,
  DirEntry,
  DriverExec,
  DriverHandle,
  DriverProcess,
  DriverPty,
  EgressPolicy,
  ExecOptions,
  FileInfo,
  FsEvent,
  KernelContext,
  OutputEvent,
  Preview,
  ProcessInfo,
  PtyOptions,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
} from "../adapter/index.js";
import {
  cfErr,
  DEFAULT_SNAPSHOT_DIR,
  mapCloudflareError,
  mapCloudflareState,
  PROVIDER,
  wrapCFError,
} from "./shared.js";

// ---- Minimal structural types for @cloudflare/sandbox 0.12.x ----

export interface V0SandboxOptions {
  transport?: "http" | "rpc";
  sleepAfter?: string | number;
  keepAlive?: boolean;
  normalizeId?: boolean;
  labels?: Record<string, string>;
  [key: string]: unknown;
}

export interface V0DirectoryBackup {
  id: string;
  dir: string;
  localBucket?: boolean;
}

export interface V0TunnelInfo {
  id: string;
  port: number;
  url: string;
  hostname?: string;
  name?: string;
  createdAt?: string;
}

export interface V0LogEvent {
  type: "stdout" | "stderr" | "exit" | "error";
  data?: string;
  exitCode?: number;
  processId?: string;
  timestamp?: string;
}

export interface V0FileWatchSSEEvent {
  type: "event" | "watching" | "stopped";
  eventType?:
    | "create"
    | "modify"
    | "delete"
    | "move_to"
    | "move_from"
    | "attrib";
  path: string;
}

export interface V0CodeContext {
  id: string;
  language: string;
}

export interface V0ExecutionSession {
  id: string;
  terminal(
    request: Request,
    options?: { cols?: number; rows?: number }
  ): Promise<Response & { webSocket?: V0WorkersWebSocket | null }>;
}

export interface V0WorkersWebSocket extends WebSocket {
  accept(): void;
}

export interface V0Sandbox {
  getState(): Promise<{
    status: string;
    exitCode?: number;
    lastChange?: number;
  }>;
  exec(
    command: string
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  startProcess(
    command: string,
    options?: { cwd?: string; env?: Record<string, string>; timeout?: number }
  ): Promise<{ id: string; command: string; status: string }>;
  streamProcessLogs(processId: string): Promise<ReadableStream<Uint8Array>>;
  getProcess(
    processId: string
  ): Promise<{ id: string; command: string; status: string } | null>;
  listProcesses(): Promise<{ id: string; command: string; status: string }[]>;
  killProcess(processId: string, signal?: string): Promise<void>;
  createSession(options?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
  }): Promise<V0ExecutionSession>;
  getSession(sessionId: string): Promise<V0ExecutionSession>;
  createCodeContext(options?: {
    language?: string;
    cwd?: string;
  }): Promise<V0CodeContext>;
  runCode(
    code: string,
    options?: { context?: V0CodeContext; language?: string }
  ): Promise<{
    error?: { name: string; message: string; traceback?: string[] };
    logs: { stdout: string[]; stderr: string[] };
    results: {
      text?: string;
      html?: string;
      png?: string;
      jpeg?: string;
      svg?: string;
      markdown?: string;
      latex?: string;
    }[];
  }>;
  listFiles(
    path: string,
    options?: { includeHidden?: boolean }
  ): Promise<{
    files: {
      name: string;
      absolutePath: string;
      type: string;
      size: number;
      modifiedAt: string;
    }[];
  }>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readFile(
    path: string,
    options?: { encoding?: string }
  ): Promise<{ content: string; encoding?: string }>;
  writeFile(
    path: string,
    content: string,
    options?: { encoding?: string }
  ): Promise<unknown>;
  renameFile(from: string, to: string): Promise<unknown>;
  watch(
    path: string,
    options?: { recursive?: boolean }
  ): Promise<ReadableStream<Uint8Array>>;
  containerFetch(
    url: string,
    init: RequestInit,
    port?: number
  ): Promise<Response>;
  tunnels: {
    get(port: number, options?: { name?: string }): Promise<V0TunnelInfo>;
    list(): Promise<V0TunnelInfo[]>;
    destroy(portOrInfo: number | V0TunnelInfo): Promise<void>;
  };
  createBackup(options: {
    dir: string;
    name?: string;
    ttl?: number;
    localBucket?: boolean;
  }): Promise<V0DirectoryBackup>;
  restoreBackup(backup: V0DirectoryBackup): Promise<unknown>;
  setAllowedHosts(hosts: string[]): Promise<void>;
  setDeniedHosts(hosts: string[]): Promise<void>;
  setEnvVars(env: Record<string, string | undefined>): Promise<void>;
  setSleepAfter(sleepAfter: string | number): Promise<void>;
  stop(): Promise<void>;
  destroy(): Promise<void>;
}

export interface V0Module {
  getSandbox(
    binding: unknown,
    id: string,
    options?: V0SandboxOptions
  ): V0Sandbox;
  parseSSEStream<T>(
    stream: ReadableStream<Uint8Array>,
    signal?: AbortSignal
  ): AsyncIterable<T>;
}

export interface V0DriverOptions {
  binding: unknown;
  sandboxOptions?: V0SandboxOptions;
  namedTunnels?: boolean;
  snapshotDir?: string;
  snapshotTtlSeconds?: number;
  localBackups?: boolean;
}

/** @deprecated Capability table for `@cloudflare/sandbox` 0.12.x. */
export const CLOUDFLARE_V0_CAPS = {
  background: "native",
  codeInterpreter: "native",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "native",
  fork: "unsupported",
  gpu: "unsupported",
  killProcess: "native",
  list: "unsupported",
  metrics: "unsupported",
  pause: "unsupported",
  privatePreview: "unsupported",
  proxiedFetch: "native",
  pty: "native",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "native",
  stdin: "unsupported",
  stop: "native",
  streaming: "native",
  templateBuild: "unsupported",
  volumes: "unsupported",
} as const satisfies CapabilityMap;

export type CloudflareV0Caps = typeof CLOUDFLARE_V0_CAPS;

/** @deprecated Flags for `@cloudflare/sandbox` 0.12.x (tunnel previews, no per-container sizing). */
export const CLOUDFLARE_V0_FLAGS: CapabilityFlags = {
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
};

let warned = false;

/** Test seam: re-arm the once-per-process deprecation warning. */
export function resetV0WarningForTesting(): void {
  warned = false;
}

/**
 * Warn once per process that 0.12 is in use. `via: "cloudflare"` is the
 * auto-detected path (`cloudflare()` found 0.12): it also explains that
 * capabilities switched at runtime while TypeScript types still describe 1.0.
 */
export function warnV0Deprecated(via?: "cloudflare"): void {
  if (!warned) {
    warned = true;
    console.warn(
      "[sbox] sbox-sdk/cloudflare is running against @cloudflare/sandbox 0.12.x, which gets fixes only until 2026-12-31. " +
        `Upgrade to @cloudflare/sandbox 1.0. See https://developers.cloudflare.com/sandbox/sdk/migrate/api-map/${
          via === "cloudflare"
            ? " `cloudflare()` detected 0.12 and switched its runtime capabilities (codeInterpreter, contexts, files.watch, tunnel previews) to the 0.12 set, but its TypeScript types describe 1.0. Use `cloudflareV0()` for full 0.12 types."
            : ""
        }`
    );
  }
}

function toSleepAfter(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))}s`;
}

/** `<backup id>:<dir>`, so a snapshot id alone is enough to restore. */
export function encodeBackupRef(b: V0DirectoryBackup): string {
  return `${b.id}:${b.dir}`;
}

export function decodeBackupRef(
  ref: string,
  fallbackDir: string,
  localBucket?: boolean
): V0DirectoryBackup {
  const i = ref.indexOf(":");
  const id = i === -1 ? ref : ref.slice(0, i);
  const dir = i === -1 ? fallbackDir : ref.slice(i + 1);
  return { dir, id, ...(localBucket ? { localBucket } : {}) };
}

/**
 * Apply an `EgressPolicy` through the 0.12 Containers outbound proxy's runtime
 * host lists. Hostname-based only: CIDRs and credential injection are not
 * available on 0.12.
 */
export async function applyEgressV0(
  s: V0Sandbox,
  policy: EgressPolicy
): Promise<void> {
  if (policy.inject?.length) {
    throw new NotSupportedError(PROVIDER, "network.inject");
  }
  if (policy.cidrs?.length || policy.deny?.cidrs?.length) {
    throw cfErr(
      "Validation",
      "Cloudflare egress filters by hostname; CIDR rules are not supported"
    );
  }
  const denied = policy.deny?.domains ?? [];
  const blockAll =
    policy.mode === "block-all" ||
    (policy.mode === "allow-list" && !policy.domains?.length);
  if (blockAll) {
    await s.setAllowedHosts([]);
    await s.setDeniedHosts(["*"]);
    return;
  }
  await s.setAllowedHosts(
    policy.mode === "allow-all" ? ["*"] : (policy.domains ?? [])
  );
  await s.setDeniedHosts(denied);
}

const enc = new TextEncoder();

function fsEventOf(ev: V0FileWatchSSEEvent): FsEvent | undefined {
  if (ev.type !== "event") {
    return undefined;
  }
  switch (ev.eventType) {
    case "create":
    case "move_to": {
      return { path: ev.path, type: "create" };
    }
    case "delete":
    case "move_from": {
      return { path: ev.path, type: "delete" };
    }
    case "modify":
    case "attrib": {
      return { path: ev.path, type: "modify" };
    }
    default: {
      return undefined;
    }
  }
}

function mapResult(
  r: Awaited<ReturnType<V0Sandbox["runCode"]>>["results"][number]
): {
  mime: Record<string, string>;
  text?: string;
} {
  const mime: Record<string, string> = {};
  const put = (v: string | undefined, mt: string): void => {
    if (typeof v === "string") {
      mime[mt] = v;
    }
  };
  put(r.text, "text/plain");
  put(r.html, "text/html");
  put(r.png, "image/png");
  put(r.jpeg, "image/jpeg");
  put(r.svg, "image/svg+xml");
  put(r.markdown, "text/markdown");
  put(r.latex, "text/latex");
  return { mime, ...(r.text === undefined ? {} : { text: r.text }) };
}

async function openPty(
  session: V0ExecutionSession,
  o: PtyOptions
): Promise<DriverPty> {
  const res = await session.terminal(
    new Request("http://localhost/ws/pty", {
      headers: { Upgrade: "websocket" },
    }),
    {
      ...(o.cols ? { cols: o.cols } : {}),
      ...(o.rows ? { rows: o.rows } : {}),
    }
  );
  const ws = res.webSocket;
  if (!ws) {
    throw cfErr(
      "Provider",
      `terminal() did not upgrade to a WebSocket (HTTP ${res.status})`
    );
  }
  ws.accept();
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
  if (o.cmd) {
    ws.send(enc.encode(`exec ${o.cmd}\n`));
  }
  return {
    id: session.id,
    async kill() {
      killed = true;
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

/** Build a 0.12.x driver backed by `@cloudflare/sandbox` 0.12 `getSandbox()`. */
export function createV0Driver(
  opts: V0DriverOptions,
  mod: V0Module
): Pick<
  SandboxProvider<CloudflareV0Caps, V0Sandbox>,
  "create" | "connect" | "getOrCreate"
> {
  const snapshotDir = opts.snapshotDir ?? DEFAULT_SNAPSHOT_DIR;

  const getStub = (id: string, extra?: V0SandboxOptions): V0Sandbox => {
    const options = { ...opts.sandboxOptions, ...extra };
    return Object.keys(options).length > 0
      ? mod.getSandbox(opts.binding, id, options)
      : mod.getSandbox(opts.binding, id);
  };

  const makeHandle = (
    s: V0Sandbox,
    id: string,
    metadata: Record<string, string> = {}
  ): DriverHandle<V0Sandbox> => {
    const contexts = new Map<string, V0CodeContext>();

    const startProcess = async (
      cmd: string,
      o: ExecOptions
    ): Promise<{ processId: string; queue: AsyncQueue<OutputEvent> }> => {
      const startedAt = Date.now();
      let command = cmd;
      if (typeof o.stdin === "string" || o.stdin instanceof Uint8Array) {
        const bytes =
          typeof o.stdin === "string" ? enc.encode(o.stdin) : o.stdin;
        command = `printf '%s' ${shellQuote(bytesToBase64(bytes))} | base64 -d | { ${cmd}\n}`;
      }
      const proc = await s.startProcess(command, {
        ...(o.cwd ? { cwd: o.cwd } : {}),
        ...(o.env ? { env: o.env } : {}),
        ...(o.timeoutMs ? { timeout: o.timeoutMs } : {}),
      });
      const queue = new AsyncQueue<OutputEvent>();
      void (async () => {
        try {
          const stream = await s.streamProcessLogs(proc.id);
          for await (const ev of mod.parseSSEStream<V0LogEvent>(stream)) {
            if (ev.type === "stdout" || ev.type === "stderr") {
              if (ev.data) {
                queue.push({ data: ev.data, type: ev.type });
              }
            } else if (ev.type === "exit") {
              const code = ev.exitCode ?? 0;
              const slack = o.timeoutMs
                ? Math.min(50, Math.floor(o.timeoutMs / 4))
                : 0;
              if (
                o.timeoutMs &&
                code !== 0 &&
                Date.now() - startedAt >= o.timeoutMs - slack
              ) {
                queue.fail(
                  new SandboxError(
                    "Timeout",
                    `command timed out after ${o.timeoutMs}ms`,
                    { provider: PROVIDER, timedOut: true }
                  )
                );
                return;
              }
              queue.push({ exitCode: code, type: "exit" });
              queue.close();
              return;
            } else if (ev.type === "error") {
              throw cfErr("Provider", ev.data || "process failed");
            }
          }
          throw cfErr("Provider", "log stream ended without an exit event");
        } catch (error) {
          queue.fail(wrapCFError(error));
        }
      })();
      return { processId: proc.id, queue };
    };

    const asProcess = (
      processId: string,
      queue: AsyncQueue<OutputEvent>
    ): DriverProcess => ({
      id: processId,
      async kill(signal?: string) {
        await s.killProcess(processId, signal);
      },
      pid: Promise.resolve(processId),
      [Symbol.asyncIterator]: () => queue.iterator(),
    });

    const tunnelOptions = (port: number) =>
      opts.namedTunnels
        ? {
            name: `p${port}-${id}`
              .toLowerCase()
              .replaceAll(/[^a-z0-9-]+/g, "-")
              .slice(0, 63)
              .replace(/-+$/, ""),
          }
        : undefined;

    const tunnelPreview = (t: V0TunnelInfo): Preview => ({
      auth: { type: "public" },
      port: t.port,
      url: t.url,
    });

    return {
      async connectProcess(processId: string): Promise<DriverProcess> {
        const proc = await s.getProcess(processId);
        if (!proc) {
          throw cfErr("NotFound", `no process ${processId}`);
        }
        const queue = new AsyncQueue<OutputEvent>();
        void (async () => {
          try {
            const stream = await s.streamProcessLogs(processId);
            for await (const ev of mod.parseSSEStream<V0LogEvent>(stream)) {
              if (ev.type === "stdout" || ev.type === "stderr") {
                if (ev.data) {
                  queue.push({ data: ev.data, type: ev.type });
                }
              } else if (ev.type === "exit") {
                queue.push({ exitCode: ev.exitCode ?? 0, type: "exit" });
                break;
              }
            }
            queue.close();
          } catch (error) {
            queue.fail(wrapCFError(error));
          }
        })();
        return asProcess(processId, queue);
      },

      async connectPty(ptyId: string): Promise<DriverPty> {
        return openPty(await s.getSession(ptyId), {});
      },

      async createContext(o: {
        language?: string;
        cwd?: string;
      }): Promise<KernelContext> {
        const language = o.language ?? "python";
        if (
          language !== "python" &&
          language !== "javascript" &&
          language !== "typescript"
        ) {
          throw cfErr(
            "Validation",
            `unsupported kernel language '${language}'`
          );
        }
        const c = await s.createCodeContext({
          language,
          ...(o.cwd ? { cwd: o.cwd } : {}),
        });
        contexts.set(c.id, c);
        return { id: c.id, language: c.language };
      },

      async createPty(o: PtyOptions): Promise<DriverPty> {
        const session = await s.createSession({
          ...(o.cwd ? { cwd: o.cwd } : {}),
          ...(o.env ? { env: o.env } : {}),
        });
        return openPty(session, o);
      },

      async destroy(): Promise<void> {
        await s.destroy();
      },

      exec(cmd: string, o: ExecOptions): DriverExec {
        const started = startProcess(cmd, o);
        started.catch(() => {});
        o.signal?.addEventListener(
          "abort",
          () => {
            void started
              .then((p) => s.killProcess(p.processId))
              .catch(() => {});
          },
          { once: true }
        );
        return {
          async kill(signal?: string) {
            const { processId } = await started;
            await s.killProcess(processId, signal);
          },
          pid: started.then((p) => p.processId).catch(() => ""),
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
        if (eopts.private) {
          throw new NotSupportedError(PROVIDER, "ports.expose(private)");
        }
        const options = tunnelOptions(port);
        const t = options
          ? await s.tunnels.get(port, options)
          : await s.tunnels.get(port);
        return tunnelPreview(t);
      },

      async getInfo(): Promise<SandboxInfo> {
        const state = await s.getState();
        return {
          id,
          metadata,
          name: id,
          provider: PROVIDER,
          raw: state,
          state: mapCloudflareState(state),
        };
      },

      id,

      async killProcess(processId: string, signal: string | undefined) {
        await s.killProcess(processId, signal);
      },

      async listDir(path: string): Promise<DirEntry[]> {
        const r = await s.listFiles(path, { includeHidden: true });
        return r.files.map((f) => ({
          name: f.name,
          path: f.absolutePath,
          type:
            f.type === "directory"
              ? "dir"
              : f.type === "symlink"
                ? "symlink"
                : "file",
        }));
      },

      async listPorts(): Promise<Preview[]> {
        return (await s.tunnels.list()).map(tunnelPreview);
      },

      async listProcesses(): Promise<ProcessInfo[]> {
        return (await s.listProcesses())
          .filter((p) => p.status === "running" || p.status === "starting")
          .map((p) => ({ cmd: p.command, id: p.id }));
      },

      async mkdir(path: string, recursive: boolean): Promise<void> {
        await s.mkdir(path, { recursive });
      },

      name: id,

      proxyFetch(
        port: number,
        path: string | undefined,
        init: RequestInit | undefined
      ): Promise<Response> {
        const url = `http://localhost:${port}${path ?? "/"}`;
        return s.containerFetch(url, init ?? {}, port);
      },

      raw: s,

      async readFile(path: string): Promise<Uint8Array> {
        const r = await s.readFile(path, { encoding: "base64" });
        return r.encoding === "utf-8"
          ? enc.encode(r.content)
          : base64ToBytes(r.content);
      },

      async rename(from: string, to: string): Promise<void> {
        await s.renameFile(from, to);
      },

      async restoreSnapshot(ref: string): Promise<void> {
        await s.restoreBackup(
          decodeBackupRef(ref, snapshotDir, opts.localBackups)
        );
      },

      async resume(): Promise<void> {
        await s.exec("true");
      },

      async runCode(
        code: string,
        o: { context?: KernelContext; language?: string }
      ): Promise<CodeExecution> {
        const context = o.context ? contexts.get(o.context.id) : undefined;
        if (o.context && !context) {
          throw cfErr("NotFound", `no code context ${o.context.id}`);
        }
        const language = o.language;
        if (
          language !== undefined &&
          language !== "python" &&
          language !== "javascript" &&
          language !== "typescript"
        ) {
          throw cfErr("Validation", `unsupported language '${language}'`);
        }
        const exec = await s.runCode(code, {
          ...(context ? { context } : {}),
          ...(language ? { language } : {}),
        });
        return {
          ...(exec.error
            ? {
                error: {
                  name: exec.error.name,
                  value: exec.error.message,
                  ...(exec.error.traceback
                    ? { traceback: exec.error.traceback.join("\n") }
                    : {}),
                },
              }
            : {}),
          logs: { stderr: exec.logs.stderr, stdout: exec.logs.stdout },
          results: exec.results.map(mapResult),
        };
      },

      async setEgressPolicy(policy: EgressPolicy): Promise<void> {
        await applyEgressV0(s, policy);
      },

      async setTimeout(ttlMs: number): Promise<void> {
        await s.setSleepAfter(toSleepAfter(ttlMs));
      },

      async snapshot(o: { name?: string }) {
        const backup = await s.createBackup({
          dir: snapshotDir,
          ...(o.name ? { name: o.name } : {}),
          ...(opts.snapshotTtlSeconds ? { ttl: opts.snapshotTtlSeconds } : {}),
          ...(opts.localBackups ? { localBucket: true } : {}),
        });
        return {
          createdAt: new Date(),
          id: encodeBackupRef(backup),
          includesMemory: false,
          provider: PROVIDER,
          raw: backup,
          ...(o.name ? { name: o.name } : {}),
        };
      },

      async spawn(cmd: string, o: ExecOptions): Promise<DriverProcess> {
        const { processId, queue } = await startProcess(cmd, o);
        return asProcess(processId, queue);
      },

      async stat(path: string): Promise<FileInfo> {
        const trimmed = path.replace(/\/+$/, "") || "/";
        if (trimmed === "/") {
          return { path: "/", size: 0, type: "dir" };
        }
        const i = trimmed.lastIndexOf("/");
        const parent = i <= 0 ? "/" : trimmed.slice(0, i);
        const base = trimmed.slice(i + 1);
        const r = await s.listFiles(parent, { includeHidden: true });
        const f = r.files.find((x) => x.name === base);
        if (!f) {
          throw cfErr("NotFound", `not found: '${path}'`);
        }
        return {
          mtime: new Date(f.modifiedAt),
          path: f.absolutePath,
          size: f.size,
          type:
            f.type === "directory"
              ? "dir"
              : f.type === "symlink"
                ? "symlink"
                : "file",
        };
      },

      async stop(): Promise<void> {
        await s.stop();
      },

      async unexposePort(port: number): Promise<void> {
        await s.tunnels.destroy(port);
      },

      async watch(path: string, cb: (e: FsEvent) => void, recursive: boolean) {
        const stream = await s.watch(path, { recursive });
        const ac = new AbortController();
        void (async () => {
          try {
            for await (const ev of mod.parseSSEStream<V0FileWatchSSEEvent>(
              stream,
              ac.signal
            )) {
              const e = fsEventOf(ev);
              if (e) {
                cb(e);
              }
              if (ev.type === "stopped") {
                return;
              }
            }
          } catch {
            /* stream closed */
          }
        })();
        return async () => {
          ac.abort();
          await stream.cancel().catch(() => {});
        };
      },

      async writeFile(path: string, data: Uint8Array): Promise<void> {
        await s.writeFile(path, bytesToBase64(data), { encoding: "base64" });
      },
    };
  };

  const prepare = async (
    spec: ResolvedSandboxSpec,
    id: string,
    restore: boolean
  ): Promise<DriverHandle<V0Sandbox>> => {
    if (spec.template) {
      throw cfErr(
        "Validation",
        "Cloudflare sandboxes take their image from wrangler config; `template` is not supported"
      );
    }
    if (spec.region) {
      throw cfErr(
        "Validation",
        "Cloudflare places containers itself; `region` is not supported"
      );
    }
    if (spec.volumes?.length) {
      throw cfErr(
        "Validation",
        "Cloudflare 0.12 has no volumes; mount a bucket with raw().mountBucket()"
      );
    }
    if (spec.resources?.gpu || spec.resources?.gpuCount) {
      throw cfErr("Validation", "Cloudflare containers have no GPUs");
    }
    const lc = spec.lifecycle;
    const idle = lc?.idleTimeoutMs ?? lc?.maxAgeMs ?? spec.ttlMs;
    const metadata = spec.metadata ?? {};
    const stub = getStub(id, {
      ...(Object.keys(metadata).length > 0 ? { labels: metadata } : {}),
      ...(idle === undefined ? {} : { sleepAfter: toSleepAfter(idle) }),
    });
    const env: Record<string, string> = { ...spec.env };
    for (const sec of spec.secrets ?? []) {
      if ((sec.mode ?? "env") === "egress") {
        throw new NotSupportedError(PROVIDER, "secrets (mode: egress)");
      }
      if (sec.value === undefined) {
        throw cfErr(
          "Validation",
          `secret '${sec.name}' needs a value: Cloudflare has no secret vault`
        );
      }
      env[sec.envVar ?? sec.name] = sec.value;
    }
    if (Object.keys(env).length > 0) {
      await stub.setEnvVars(env);
    }
    if (spec.network) {
      await applyEgressV0(stub, spec.network);
    }
    await stub.exec("true");
    if (restore && spec.fromSnapshot) {
      await stub.restoreBackup(
        decodeBackupRef(spec.fromSnapshot, snapshotDir, opts.localBackups)
      );
    }
    return makeHandle(stub, id, metadata);
  };

  return {
    connect(id: string): DriverHandle<V0Sandbox> {
      return makeHandle(getStub(id), id);
    },
    create(spec: ResolvedSandboxSpec, ctx: CallContext) {
      const id =
        spec.name ?? ctx.idempotencyKey ?? globalThis.crypto.randomUUID();
      return prepare(spec, id, true);
    },
    async getOrCreate(spec: ResolvedSandboxSpec & { name: string }) {
      const stub = getStub(spec.name);
      const state = await stub.getState();
      return prepare(spec, spec.name, mapCloudflareState(state) !== "running");
    },
  };
}

export { mapCloudflareError };
