/**
 * `sbox-sdk/cloudflare/worker` — Durable Object and WorkerEntrypoint exports for
 * `@cloudflare/sandbox` 1.0.x.
 *
 * Re-export these from your Cloudflare Worker entry:
 * ```ts
 * export {
 *   Sandbox,
 *   Outbound,
 *   DirectoryBackupGateway,
 * } from "sbox-sdk/cloudflare/worker";
 * ```
 */
import {
  DirectoryBackup,
  DirectoryBackupGateway,
  Files,
  S3Gateway,
  SandboxFileError,
} from "@cloudflare/sandbox";
import type {
  DirectoryBackupGatewayBinding,
  DirectoryBackupRecord as CFDirectoryBackupRecord,
} from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

import {
  clampInactivityMs,
  evaluateOutboundRequest,
  generatePreviewToken,
  PROVIDER,
} from "./shared.js";
import type {
  BackupStorageConfig,
  ContainerInstance,
  ContainerStateSnapshot,
  DirEntryPayload,
  ExecStreamEvent,
  ExposedPortRecord,
  FileStatPayload,
  ForkPreparation,
  ProcessListRecord,
  SandboxStartConfig,
  SnapshotCreatePayload,
  SnapshotRestorePayload,
  DirectoryBackupRecord,
  StoredOutboundRule,
} from "./shared.js";

// Structural Workers runtime types (mirrors `@cloudflare/workers-types`
// `Container` / `ExecProcess` / `WebSocketPair` without polluting global DOM
// or Node types in `sbox-sdk`'s non-Worker compilation).
type DOState = ConstructorParameters<typeof DurableObject>[0];

interface CFExecProcess {
  readonly stdin: WritableStream<Uint8Array> | null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly pid: number;
  readonly isPty: boolean;
  readonly exitCode: Promise<number>;
  kill(signal?: number): void;
  resize(cols: number, rows: number): void;
}

interface CFFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

type CFStartupOptions = {
  entrypoint?: string[];
  enableInternet?: boolean;
  env?: Record<string, string>;
  instance?: ContainerInstance;
  labels?: Record<string, string>;
} & (
  | { image: string; containerSnapshot?: never }
  | { image?: never; containerSnapshot?: { id: string } }
);

interface CFContainer {
  readonly running: boolean;
  readonly images: Record<string, string>;
  start(options?: CFStartupOptions): void;
  monitor(): Promise<void>;
  destroy(error?: unknown): Promise<void>;
  getTcpPort(port: number): CFFetcher;
  setInactivityTimeout(durationMs: number | bigint): Promise<void>;
  interceptOutboundHttp(addr: string, binding: CFFetcher): Promise<void>;
  interceptAllOutboundHttp(binding: CFFetcher): Promise<void>;
  interceptOutboundHttps(addr: string, binding: CFFetcher): Promise<void>;
  snapshotContainer(options?: {
    name?: string;
  }): Promise<{ id: string; size: number; name?: string }>;
  exec(
    cmd: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      user?: string;
      signal?: AbortSignal;
      pty?: boolean | { cols?: number; rows?: number };
      stdin?: ReadableStream<Uint8Array> | "pipe";
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore" | "combined";
    }
  ): Promise<CFExecProcess>;
  inspect(): Promise<{ labels: Record<string, string>; image: string } | null>;
}

interface WorkersWebSocket extends WebSocket {
  accept(): void;
}

function createWebSocketPair(): [WorkersWebSocket, WorkersWebSocket] {
  const Ctor = (
    globalThis as unknown as {
      WebSocketPair: new () => { 0: WorkersWebSocket; 1: WorkersWebSocket };
    }
  ).WebSocketPair;
  const pair = new Ctor();
  return [pair[0], pair[1]];
}

export { DirectoryBackupGateway, S3Gateway };

const CONFIG_KEY = "sbox:config";
const PORTS_KEY = "sbox:ports";
const CA_CERT = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
const CA_SYSTEM = "/etc/ssl/certs/ca-certificates.system.crt";
const TRUST_SCRIPT = `if [ -f ${CA_BUNDLE} ]; then
  [ -e ${CA_SYSTEM} ] || { cp ${CA_BUNDLE} ${CA_SYSTEM}.tmp && mv ${CA_SYSTEM}.tmp ${CA_SYSTEM}; }
  i=0; while [ ! -s ${CA_CERT} ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
  if [ -s ${CA_CERT} ]; then cat ${CA_SYSTEM} ${CA_CERT} > ${CA_BUNDLE}.tmp && mv ${CA_BUNDLE}.tmp ${CA_BUNDLE}; fi
fi`;

const SIGNAL_NUMBERS: Record<string, number> = {
  ABRT: 6,
  ALRM: 14,
  BUS: 7,
  FPE: 8,
  HUP: 1,
  ILL: 4,
  INT: 2,
  KILL: 9,
  PIPE: 13,
  QUIT: 3,
  SEGV: 11,
  SIGABRT: 6,
  SIGALRM: 14,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGHUP: 1,
  SIGILL: 4,
  SIGINT: 2,
  SIGKILL: 9,
  SIGPIPE: 13,
  SIGQUIT: 3,
  SIGSEGV: 11,
  SIGTERM: 15,
  SIGTRAP: 5,
  SIGUSR1: 10,
  SIGUSR2: 12,
  TERM: 15,
  TRAP: 5,
  USR1: 10,
  USR2: 12,
};

function toSignalNumber(signal: string | undefined): number {
  if (!signal) {
    return 15;
  }
  const upper = signal.trim().toUpperCase();
  if (upper in SIGNAL_NUMBERS) {
    return SIGNAL_NUMBERS[upper]!;
  }
  const parsed = Number(upper);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 64) {
    return parsed;
  }
  // Never silently downgrade an unknown signal (e.g. a typo for SIGKILL) to SIGTERM.
  throw Object.assign(new Error(`unknown signal '${signal}'`), {
    code: "EINVAL",
  });
}

function parentDirOf(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) {
    return "/";
  }
  return trimmed.slice(0, idx);
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.byteLength !== bb.byteLength) {
    return false;
  }
  const subtle = crypto.subtle as {
    timingSafeEqual?: (x: Uint8Array, y: Uint8Array) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ab, bb);
  }
  let mismatch = 0;
  for (let i = 0; i < ab.byteLength; i++) {
    mismatch += ab[i] === bb[i] ? 0 : 1;
  }
  return mismatch === 0;
}

function mapFileType(t: string): "file" | "dir" | "symlink" {
  if (t === "directory") {
    return "dir";
  }
  if (t === "symlink") {
    return "symlink";
  }
  return "file";
}

function upgradeResponse(client: WorkersWebSocket, headers: Headers): Response {
  try {
    return new Response(null, {
      headers,
      status: 101,
      webSocket: client,
    } as ResponseInit);
  } catch (error) {
    // Node/undici rejects status 101 on `new Response`; fall back for offline test fakes.
    if (error instanceof RangeError) {
      return Object.assign(new Response(null, { headers, status: 200 }), {
        webSocket: client,
      });
    }
    throw error;
  }
}

function bridgeWebSockets(response: Response): Response {
  const upstream = (response as Response & { webSocket?: WebSocket | null })
    .webSocket;
  if (!upstream) {
    return response;
  }
  const pair = createWebSocketPair();
  const client = pair[0];
  const server = pair[1];
  const upstreamWs = upstream as WorkersWebSocket;
  upstreamWs.accept();
  server.accept();

  const relay = (from: WebSocket, to: WebSocket) => {
    from.addEventListener("message", (event) => {
      try {
        to.send(event.data);
      } catch {
        from.close(1011, "Peer closed");
      }
    });
    from.addEventListener("close", (event) => {
      const code =
        event.code === 1005 || event.code === 1006 ? 1000 : event.code;
      try {
        to.close(code, event.reason);
      } catch {
        // already closed
      }
    });
  };
  relay(server, upstreamWs);
  relay(upstreamWs, server);

  const headers = new Headers();
  const protocol = response.headers.get("Sec-WebSocket-Protocol");
  if (protocol) {
    headers.set("Sec-WebSocket-Protocol", protocol);
  }
  return upgradeResponse(client, headers);
}

interface ManagedCommand {
  id: string;
  cmd: string;
  proc: CFExecProcess;
  abort: AbortController;
  stdinWriter?: WritableStreamDefaultWriter<Uint8Array>;
  history: ExecStreamEvent[];
  done: boolean;
  listeners: Set<(ev: ExecStreamEvent) => void>;
}

interface ManagedPty {
  id: string;
  proc: CFExecProcess;
  abort: AbortController;
  stdinWriter: WritableStreamDefaultWriter<Uint8Array>;
  history: Uint8Array[];
  historyBytes: number;
  done: boolean;
  exitCode?: number;
  listeners: Set<{
    onData: (chunk: Uint8Array) => void;
    onExit: (code: number) => void;
  }>;
}

const enc = new TextEncoder();

function encodeEventLine(ev: ExecStreamEvent): Uint8Array {
  return enc.encode(`${JSON.stringify(ev)}\n`);
}

function attachCommandStream(mc: ManagedCommand): ReadableStream<Uint8Array> {
  let listener: ((ev: ExecStreamEvent) => void) | undefined;
  return new ReadableStream<Uint8Array>({
    cancel() {
      if (listener) {
        mc.listeners.delete(listener);
      }
    },
    start(controller) {
      for (const ev of mc.history) {
        controller.enqueue(encodeEventLine(ev));
      }
      if (mc.done) {
        controller.close();
        return;
      }
      listener = (ev) => {
        try {
          controller.enqueue(encodeEventLine(ev));
          if (ev.t === "x" || ev.t === "to" || ev.t === "err") {
            controller.close();
            if (listener) {
              mc.listeners.delete(listener);
            }
          }
        } catch {
          if (listener) {
            mc.listeners.delete(listener);
          }
        }
      };
      mc.listeners.add(listener);
    },
  });
}

/**
 * Outbound HTTP/HTTPS interceptor for `@cloudflare/sandbox` 1.0.
 * Evaluates `StoredOutboundRule` passed via `this.ctx.exports.Outbound({ props })`.
 */
export class Outbound extends WorkerEntrypoint<
  Record<string, unknown>,
  StoredOutboundRule
> {
  override async fetch(request: Request): Promise<Response> {
    const rules = this.ctx.props;
    const url = new URL(request.url);
    const decision = evaluateOutboundRequest(
      rules,
      url,
      request.headers,
      this.env
    );
    if (decision.action === "block") {
      return new Response("Origin is disallowed", { status: 520 });
    }
    // `redirect: "manual"`: hand 3xx responses back to the container, which
    // re-requests through this interceptor so every hop is re-evaluated against
    // the allow/deny rules (following here would let an allowed host redirect
    // to a denied one, and would replay injected credentials to it).
    return fetch(
      new Request(request, { headers: decision.headers, redirect: "manual" })
    );
  }
}

type ExportsWithSbox = Record<string, unknown> & {
  Outbound?: (opts: { props: StoredOutboundRule }) => CFFetcher;
  DirectoryBackupGateway?: DirectoryBackupGatewayBinding;
};

/**
 * Durable Object class backing `sbox-sdk/cloudflare` on `@cloudflare/sandbox` 1.0.
 * Wraps `this.ctx.container`, `@cloudflare/sandbox` `Files` and `DirectoryBackup`,
 * PTY WebSockets, and `getTcpPort()` forwarding.
 */
export class Sandbox<
  Env extends Record<string, unknown> = Record<string, unknown>,
> extends DurableObject<Env> {
  readonly #files: Files;
  readonly #commands = new Map<string, ManagedCommand>();
  readonly #ptys = new Map<string, ManagedPty>();
  #setup: Promise<void> | null = null;
  #setupPending = false;
  #stoppedCleanly = false;
  #lastExitError: unknown;
  #monitoring = false;

  constructor(ctx: DOState, env: Env) {
    super(ctx, env);
    const container = this.ctx.container as CFContainer | undefined;
    if (!container) {
      throw new Error(
        `[${PROVIDER}] No container is configured on this Durable Object`
      );
    }
    this.#files = new Files(container as never);
    if (container.running) {
      void this.ctx.blockConcurrencyWhile(async () => {
        const cfg = await this.ctx.storage.get<SandboxStartConfig>(CONFIG_KEY);
        if (cfg?.inactivityTimeoutMs !== undefined) {
          await container.setInactivityTimeout(
            clampInactivityMs(cfg.inactivityTimeoutMs)
          );
        }
      });
    }
  }

  get #container(): CFContainer {
    const container = this.ctx.container as CFContainer | undefined;
    if (!container) {
      throw new Error(
        `[${PROVIDER}] No container is configured on this Durable Object`
      );
    }
    return container;
  }

  #exports(): ExportsWithSbox {
    return this.ctx.exports as ExportsWithSbox;
  }

  async #getConfig(): Promise<SandboxStartConfig> {
    return (await this.ctx.storage.get<SandboxStartConfig>(CONFIG_KEY)) ?? {};
  }

  #resolveImage(cfg: SandboxStartConfig): string {
    const images = this.#container.images ?? {};
    if (cfg.template) {
      const mapped = images[cfg.template];
      if (!mapped) {
        throw new Error(
          `Unknown container image template '${cfg.template}'; configured images: ${Object.keys(images).join(", ") || "(none)"}`
        );
      }
      return mapped;
    }
    if (cfg.image) {
      return images[cfg.image] ?? cfg.image;
    }
    return (
      images.sandbox ?? Object.values(images)[0] ?? "cloudflare/debian-trixie"
    );
  }

  #monitorContainer(): void {
    if (this.#monitoring) {
      return;
    }
    this.#monitoring = true;
    void this.#container
      .monitor()
      .then(() => {
        this.#monitoring = false;
      })
      .catch((error: unknown) => {
        this.#monitoring = false;
        if (!this.#stoppedCleanly) {
          this.#lastExitError = error;
        }
      });
  }

  #backups(storage: BackupStorageConfig): DirectoryBackup {
    const gateway = this.#exports().DirectoryBackupGateway;
    if (!gateway) {
      throw new Error(
        'DirectoryBackupGateway is not exported; add `export { DirectoryBackupGateway } from "sbox-sdk/cloudflare/worker"` to your Worker entry'
      );
    }
    return new DirectoryBackup(this.#container as never, gateway, storage);
  }

  /** Resolve the R2 binding for a backup: explicit > persisted config; never a guessed default. */
  async #backupStorage(
    explicit: BackupStorageConfig | undefined
  ): Promise<BackupStorageConfig> {
    const storage = explicit ?? (await this.#getConfig()).backupStorage;
    if (!storage) {
      throw Object.assign(
        new Error(
          "No R2 backup bucket is configured; pass `backupBucket` to `cloudflare({ ... })`"
        ),
        { code: "INVALID_BACKUP_CONFIG" }
      );
    }
    return storage;
  }

  /**
   * Route container HTTP/HTTPS egress through the `Outbound` entrypoint.
   *
   * Fails closed: without an `Outbound` export nothing filters a container that
   * has Internet access, so this throws instead of returning. The only case it
   * may skip is a container that this very call chain just started with
   * `enableInternet: false` (`freshStart`) and a pure block-all rule set.
   *
   * Scope: this filters HTTP/HTTPS by hostname only. Raw TCP/UDP is not
   * intercepted; only `enableInternet: false` at container start blocks it.
   */
  async #applyOutbound(
    rules: StoredOutboundRule,
    freshStart = false
  ): Promise<void> {
    const outbound = this.#exports().Outbound;
    if (!outbound) {
      if (freshStart && !rules.enableInternet) {
        return;
      }
      throw new Error(
        'Outbound WorkerEntrypoint is not exported, so egress rules cannot be enforced on a running container; add `export { Outbound } from "sbox-sdk/cloudflare/worker"` to your Worker entry'
      );
    }
    const fetcher = outbound({ props: rules });
    await this.#container.interceptAllOutboundHttp(fetcher);
    await this.#container.interceptOutboundHttps("*", fetcher);
    const trust = await this.#container.exec(["sh", "-c", TRUST_SCRIPT]);
    await trust.exitCode;
  }

  /**
   * Single-flight: concurrent callers share one in-flight setup (the promise is
   * published synchronously, before any `await`). An explicit `cfgOverride`
   * always forces a new setup, queued behind any setup still in flight.
   */
  #ensureRunning(cfgOverride?: SandboxStartConfig): Promise<void> {
    const current = this.#setup;
    if (
      cfgOverride === undefined &&
      current !== null &&
      (this.#setupPending || this.#container.running)
    ) {
      return current;
    }
    const previous = this.#setupPending ? current : null;
    this.#setupPending = true;
    const tracked: Promise<void> = (async () => {
      if (previous) {
        await previous.catch(() => {});
      }
      await this.#runSetup(cfgOverride ?? (await this.#getConfig()));
    })().then(
      () => {
        if (this.#setup === tracked) {
          this.#setupPending = false;
        }
      },
      (error: unknown) => {
        if (this.#setup === tracked) {
          this.#setup = null;
          this.#setupPending = false;
        }
        throw error;
      }
    );
    this.#setup = tracked;
    return tracked;
  }

  async #runSetup(cfg: SandboxStartConfig): Promise<void> {
    const fresh = !this.#container.running;
    if (fresh) {
      this.#stoppedCleanly = false;
      this.#lastExitError = undefined;
      const enableInternet = cfg.egress
        ? cfg.egress.enableInternet
        : (cfg.enableInternet ?? true);
      const startOpts: CFStartupOptions = cfg.containerSnapshotId
        ? {
            containerSnapshot: { id: cfg.containerSnapshotId },
            enableInternet,
            ...(cfg.env ? { env: cfg.env } : {}),
            ...(cfg.instance ? { instance: cfg.instance } : {}),
            ...(cfg.labels ? { labels: cfg.labels } : {}),
          }
        : {
            enableInternet,
            image: this.#resolveImage(cfg),
            ...(cfg.env ? { env: cfg.env } : {}),
            ...(cfg.instance ? { instance: cfg.instance } : {}),
            ...(cfg.labels ? { labels: cfg.labels } : {}),
          };
      this.#container.start(startOpts);
      this.#monitorContainer();
    }
    if (cfg.inactivityTimeoutMs !== undefined) {
      await this.#container.setInactivityTimeout(
        clampInactivityMs(cfg.inactivityTimeoutMs)
      );
    }
    if (cfg.backupStorage && this.#exports().DirectoryBackupGateway) {
      await this.#backups(cfg.backupStorage).intercept();
    }
    if (cfg.egress) {
      await this.#applyOutbound(cfg.egress, fresh);
    }
    if (fresh) {
      const ready = await this.#container.exec(["true"]);
      await ready.exitCode;
    }
  }

  async startSandbox(
    config: SandboxStartConfig
  ): Promise<ContainerStateSnapshot> {
    const existing = await this.#getConfig();
    const merged: SandboxStartConfig = {
      ...existing,
      ...config,
      env: { ...existing.env, ...config.env },
      labels: config.labels ?? existing.labels,
      metadata: config.metadata ?? existing.metadata,
    };
    await this.ctx.storage.put(CONFIG_KEY, merged);
    await this.#ensureRunning(merged);
    return this.getSandboxState();
  }

  async getSandboxState(): Promise<ContainerStateSnapshot> {
    const cfg = await this.#getConfig();
    const running = this.#container.running;
    const info = running
      ? await this.#container.inspect().catch(() => null)
      : null;
    const status: ContainerStateSnapshot["status"] = running
      ? "running"
      : this.#lastExitError
        ? "error"
        : "stopped";
    return {
      image: info?.image,
      labels: info?.labels ?? cfg.labels,
      metadata: cfg.metadata ?? info?.labels ?? {},
      running,
      status,
    };
  }

  async stopSandbox(): Promise<void> {
    this.#stoppedCleanly = true;
    this.#setup = null;
    this.#setupPending = false;
    if (this.#container.running) {
      await this.#container.destroy();
    }
  }

  async resumeSandbox(): Promise<void> {
    const cfg = await this.#getConfig();
    await this.#ensureRunning(cfg);
  }

  async destroySandbox(): Promise<void> {
    this.#stoppedCleanly = true;
    this.#setup = null;
    this.#setupPending = false;
    for (const mc of this.#commands.values()) {
      mc.abort.abort();
    }
    this.#commands.clear();
    for (const pty of this.#ptys.values()) {
      pty.abort.abort();
    }
    this.#ptys.clear();
    if (this.#container.running) {
      await this.#container.destroy();
    }
    await this.ctx.storage.deleteAll();
  }

  async setSandboxTimeout(ms: number): Promise<void> {
    const clamped = clampInactivityMs(ms);
    const cfg = await this.#getConfig();
    cfg.inactivityTimeoutMs = clamped;
    await this.ctx.storage.put(CONFIG_KEY, cfg);
    if (this.#container.running) {
      await this.#container.setInactivityTimeout(clamped);
    }
  }

  async setSandboxEgress(rules: StoredOutboundRule): Promise<void> {
    // Enforce first (fails closed without an `Outbound` export), persist after,
    // so a rule set that could not be applied is never recorded as active.
    if (this.#container.running) {
      await this.#applyOutbound(rules);
    }
    const cfg = await this.#getConfig();
    cfg.egress = rules;
    await this.ctx.storage.put(CONFIG_KEY, cfg);
  }

  async startCommand(
    cmd: string,
    opts: {
      cwd?: string;
      env?: Record<string, string>;
      user?: string;
      timeoutMs?: number;
      stdin?: Uint8Array;
      openStdin?: boolean;
    }
  ): Promise<{ id: string; pid: number; stream: ReadableStream<Uint8Array> }> {
    await this.#ensureRunning();
    const cfg = await this.#getConfig();
    const env = { ...cfg.env, ...opts.env };
    const abort = new AbortController();
    const needStdin = opts.openStdin || opts.stdin !== undefined;
    const proc = await this.#container.exec(["sh", "-c", cmd], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(opts.user ? { user: opts.user } : {}),
      ...(needStdin ? { stdin: "pipe" } : {}),
      signal: abort.signal,
      stderr: "pipe",
      stdout: "pipe",
    });

    const id = crypto.randomUUID();
    let stdinWriter: WritableStreamDefaultWriter<Uint8Array> | undefined;
    if (needStdin && proc.stdin) {
      stdinWriter = proc.stdin.getWriter();
      if (opts.stdin !== undefined) {
        await stdinWriter.write(opts.stdin);
      }
      if (!opts.openStdin) {
        await stdinWriter.close();
        stdinWriter = undefined;
      }
    }

    const mc: ManagedCommand = {
      abort,
      cmd,
      done: false,
      history: [],
      id,
      listeners: new Set(),
      proc,
      stdinWriter,
    };
    this.#commands.set(id, mc);

    const emit = (ev: ExecStreamEvent) => {
      mc.history.push(ev);
      if (mc.history.length > 2048) {
        mc.history.shift();
      }
      for (const fn of mc.listeners) {
        fn(ev);
      }
    };

    let timedOut = false;
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            proc.kill(9);
          } catch {
            abort.abort();
          }
          if (!mc.done) {
            mc.done = true;
            emit({ ms: opts.timeoutMs!, t: "to" });
          }
        }, opts.timeoutMs)
      : undefined;

    const pump = async (
      rs: ReadableStream<Uint8Array> | null,
      t: "o" | "e"
    ) => {
      if (!rs) {
        return;
      }
      const reader = rs.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            const tail = dec.decode();
            if (tail) {
              emit({ d: tail, t });
            }
            return;
          }
          const text = dec.decode(value, { stream: true });
          if (text) {
            emit({ d: text, t });
          }
        }
      } finally {
        reader.releaseLock();
      }
    };

    void (async () => {
      try {
        const results = await Promise.all([
          pump(proc.stdout, "o"),
          pump(proc.stderr, "e"),
          proc.exitCode,
        ]);
        const code = results[2];
        if (timer) {
          clearTimeout(timer);
        }
        if (!timedOut && !mc.done) {
          mc.done = true;
          emit({ c: code, t: "x" });
        }
      } catch (error) {
        if (timer) {
          clearTimeout(timer);
        }
        if (!timedOut && !mc.done) {
          mc.done = true;
          emit({
            m: error instanceof Error ? error.message : String(error),
            t: "err",
          });
        }
      }
    })();

    return { id, pid: proc.pid, stream: attachCommandStream(mc) };
  }

  async connectCommand(
    id: string
  ): Promise<{ id: string; pid: number; stream: ReadableStream<Uint8Array> }> {
    const mc =
      this.#commands.get(id) ??
      [...this.#commands.values()].find((c) => String(c.proc.pid) === id);
    if (!mc) {
      const err = new Error(`no process ${id}`);
      Object.assign(err, { code: "PROCESS_NOT_FOUND", httpStatus: 404 });
      throw err;
    }
    return { id: mc.id, pid: mc.proc.pid, stream: attachCommandStream(mc) };
  }

  async killCommand(id: string, signal?: string): Promise<void> {
    const mc =
      this.#commands.get(id) ??
      [...this.#commands.values()].find((c) => String(c.proc.pid) === id);
    if (!mc) {
      const err = new Error(`no process ${id}`);
      Object.assign(err, { code: "PROCESS_NOT_FOUND", httpStatus: 404 });
      throw err;
    }
    if (!mc.done) {
      mc.proc.kill(toSignalNumber(signal));
    }
  }

  async listCommands(): Promise<ProcessListRecord[]> {
    const out: ProcessListRecord[] = [];
    for (const mc of this.#commands.values()) {
      if (!mc.done) {
        out.push({ cmd: mc.cmd, id: mc.id, pid: mc.proc.pid });
      }
    }
    return out;
  }

  async writeCommandStdin(id: string, data: Uint8Array): Promise<void> {
    const mc =
      this.#commands.get(id) ??
      [...this.#commands.values()].find((c) => String(c.proc.pid) === id);
    if (!mc?.stdinWriter) {
      throw new Error(`stdin is not open for process ${id}`);
    }
    await mc.stdinWriter.write(data);
  }

  async closeCommandStdin(id: string): Promise<void> {
    const mc =
      this.#commands.get(id) ??
      [...this.#commands.values()].find((c) => String(c.proc.pid) === id);
    if (mc?.stdinWriter) {
      const w = mc.stdinWriter;
      mc.stdinWriter = undefined;
      await w.close();
    }
  }

  async readFile(path: string): Promise<Uint8Array> {
    await this.#ensureRunning();
    const res = await this.#files.readFile(path);
    return new Uint8Array(await res.arrayBuffer());
  }

  async downloadFile(path: string): Promise<ReadableStream<Uint8Array>> {
    await this.#ensureRunning();
    const res = await this.#files.readFile(path);
    return res.body ?? new ReadableStream({ start: (c) => c.close() });
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.#ensureRunning();
    try {
      await this.#files.writeFile(path, data);
    } catch (error) {
      if (SandboxFileError.is(error) && error.code === "ENOENT") {
        const parent = parentDirOf(path);
        if (parent !== "/") {
          await this.#files.mkdir(parent, { recursive: true });
          await this.#files.writeFile(path, data);
          return;
        }
      }
      throw error;
    }
  }

  async uploadFile(
    path: string,
    data: ReadableStream<Uint8Array>
  ): Promise<void> {
    await this.#ensureRunning();
    const parent = parentDirOf(path);
    if (parent !== "/") {
      await this.#files.mkdir(parent, { recursive: true });
    }
    await this.#files.writeFile(path, data);
  }

  async listDir(path: string): Promise<DirEntryPayload[]> {
    await this.#ensureRunning();
    const entries = await this.#files.readDirectory(path);
    return entries.map((e) => ({ name: e.name, type: mapFileType(e.type) }));
  }

  async mkdir(path: string, recursive: boolean): Promise<void> {
    await this.#ensureRunning();
    await this.#files.mkdir(path, { recursive });
  }

  async remove(path: string, recursive: boolean): Promise<void> {
    await this.#ensureRunning();
    await this.#files.remove(path, { force: true, recursive });
  }

  async rename(from: string, to: string): Promise<void> {
    await this.#ensureRunning();
    await this.#files.rename(from, to);
  }

  async stat(path: string): Promise<FileStatPayload> {
    await this.#ensureRunning();
    const s = await this.#files.stat(path);
    return {
      mtimeMs: s.modifiedAt.getTime(),
      size: Number(s.size),
      type: mapFileType(s.type),
    };
  }

  async exposePort(
    port: number,
    isPrivate: boolean
  ): Promise<ExposedPortRecord> {
    const ports =
      (await this.ctx.storage.get<Record<number, ExposedPortRecord>>(
        PORTS_KEY
      )) ?? {};
    const existing = ports[port];
    const token = isPrivate
      ? (existing?.token ?? generatePreviewToken())
      : undefined;
    const record: ExposedPortRecord = {
      port,
      private: isPrivate,
      ...(token ? { token } : {}),
    };
    ports[port] = record;
    await this.ctx.storage.put(PORTS_KEY, ports);
    return record;
  }

  async unexposePort(port: number): Promise<void> {
    const ports =
      (await this.ctx.storage.get<Record<number, ExposedPortRecord>>(
        PORTS_KEY
      )) ?? {};
    const next: Record<number, ExposedPortRecord> = {};
    for (const [k, v] of Object.entries(ports)) {
      if (Number(k) !== port) {
        next[Number(k)] = v;
      }
    }
    await this.ctx.storage.put(PORTS_KEY, next);
  }

  async listPorts(): Promise<ExposedPortRecord[]> {
    const ports =
      (await this.ctx.storage.get<Record<number, ExposedPortRecord>>(
        PORTS_KEY
      )) ?? {};
    return Object.values(ports);
  }

  async validatePortToken(port: number, token?: string): Promise<boolean> {
    const ports =
      (await this.ctx.storage.get<Record<number, ExposedPortRecord>>(
        PORTS_KEY
      )) ?? {};
    const record = ports[port];
    if (!record) {
      return false;
    }
    if (!record.private) {
      return true;
    }
    if (!token || !record.token) {
      return false;
    }
    return constantTimeEqual(record.token, token);
  }

  async createSnapshot(opts: {
    name?: string;
    dir?: string;
    backupStorage?: BackupStorageConfig;
  }): Promise<SnapshotCreatePayload> {
    await this.#ensureRunning();
    if (opts.backupStorage) {
      const record = await this.#backups(opts.backupStorage).backup({
        dir: opts.dir ?? "/workspace",
        ...(opts.name ? { name: opts.name } : {}),
      });
      return { kind: "backup", record };
    }
    const snap = await this.#container.snapshotContainer(
      opts.name ? { name: opts.name } : undefined
    );
    return {
      kind: "container",
      snapshot: {
        id: snap.id,
        size: snap.size,
        ...(snap.name ? { name: snap.name } : {}),
      },
    };
  }

  /**
   * Snapshot this container and hand back the *persisted* start config, so a
   * fork is built from what this Durable Object really runs with (egress
   * rules, env, labels, instance, timeouts), not from a caller's closure.
   */
  async prepareFork(): Promise<ForkPreparation> {
    await this.#ensureRunning();
    const snap = await this.#container.snapshotContainer();
    const { containerSnapshotId: _drop, ...config } = await this.#getConfig();
    return { config, snapshotId: snap.id };
  }

  async restoreSnapshot(payload: SnapshotRestorePayload): Promise<void> {
    if (payload.kind === "backup") {
      const storage = await this.#backupStorage(payload.backupStorage);
      await this.#ensureRunning();
      await this.#backups(storage).restore(
        payload.record as CFDirectoryBackupRecord
      );
      return;
    }
    const cfg = await this.#getConfig();
    if (this.#container.running) {
      this.#stoppedCleanly = true;
      await this.#container.destroy();
    }
    await this.#ensureRunning({
      ...cfg,
      containerSnapshotId: payload.id,
    });
  }

  async deleteSnapshot(
    record: DirectoryBackupRecord,
    backupStorage?: BackupStorageConfig
  ): Promise<void> {
    const storage = await this.#backupStorage(backupStorage);
    await this.#backups(storage).delete(record as CFDirectoryBackupRecord);
  }

  override async fetch(request: Request): Promise<Response> {
    const portHeader = request.headers.get("X-Sbox-Port");
    if (portHeader !== null) {
      const port = Number(portHeader);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        return new Response("Invalid port", { status: 400 });
      }
      if (!this.#container.running) {
        return new Response("Sandbox is not running", { status: 503 });
      }
      const url = new URL(request.url);
      url.protocol = "http:";
      const forwarded = new Request(url, request);
      forwarded.headers.delete("X-Sbox-Port");
      const res = await this.#container.getTcpPort(port).fetch(forwarded);
      if ((res as Response & { webSocket?: WebSocket | null }).webSocket) {
        return bridgeWebSockets(res);
      }
      return res;
    }

    const url = new URL(request.url);
    if (url.pathname === "/__sbox/pty") {
      return this.#handlePty(request, url);
    }

    return new Response("Not found", { status: 404 });
  }

  async #handlePty(request: Request, url: URL): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    await this.#ensureRunning();
    const existingId = url.searchParams.get("id");
    let pty: ManagedPty;
    if (existingId) {
      const found = this.#ptys.get(existingId);
      if (!found) {
        return new Response("PTY session not found", { status: 404 });
      }
      pty = found;
    } else {
      const cfg = await this.#getConfig();
      const cols = Number(url.searchParams.get("cols")) || 80;
      const rows = Number(url.searchParams.get("rows")) || 24;
      const cwd = url.searchParams.get("cwd") || undefined;
      const cmd = url.searchParams.get("cmd") || undefined;
      const envParam = url.searchParams.get("env");
      const extraEnv = envParam
        ? (JSON.parse(envParam) as Record<string, string>)
        : {};
      const abort = new AbortController();
      const argv = cmd ? ["sh", "-c", cmd] : ["sh"];
      const proc = await this.#container.exec(argv, {
        ...(cwd ? { cwd } : {}),
        env: { TERM: "xterm-256color", ...cfg.env, ...extraEnv },
        pty: { cols, rows },
        signal: abort.signal,
      });
      const id = crypto.randomUUID();
      pty = {
        abort,
        done: false,
        history: [],
        historyBytes: 0,
        id,
        listeners: new Set(),
        proc,
        stdinWriter: proc.stdin!.getWriter(),
      };
      this.#ptys.set(id, pty);

      void (async () => {
        if (proc.stdout) {
          const reader = proc.stdout.getReader();
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              pty.history.push(value);
              pty.historyBytes += value.byteLength;
              while (pty.historyBytes > 65_536 && pty.history.length > 1) {
                const dropped = pty.history.shift()!;
                pty.historyBytes -= dropped.byteLength;
              }
              for (const l of pty.listeners) {
                l.onData(value);
              }
            }
          } finally {
            reader.releaseLock();
          }
        }
        const code = await proc.exitCode.catch(() => 1);
        pty.done = true;
        pty.exitCode = code;
        for (const l of pty.listeners) {
          l.onExit(code);
        }
      })();
    }

    const pair = createWebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.binaryType = "arraybuffer";
    server.accept();
    server.send(JSON.stringify({ id: pty.id, type: "ready" }));

    const listener = {
      onData(chunk: Uint8Array) {
        try {
          server.send(new Uint8Array(chunk));
        } catch {
          // closed
        }
      },
      onExit(code: number) {
        try {
          server.send(JSON.stringify({ code, type: "exit" }));
          server.close(1000, `Exited with code ${code}`);
        } catch {
          // closed
        }
      },
    };

    for (const chunk of pty.history) {
      server.send(new Uint8Array(chunk));
    }
    if (pty.done) {
      listener.onExit(pty.exitCode ?? 0);
    } else {
      pty.listeners.add(listener);
    }

    server.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            cols?: number;
            rows?: number;
          };
          if (msg.type === "resize" && msg.cols && msg.rows) {
            pty.proc.resize(msg.cols, msg.rows);
          } else if (msg.type === "kill") {
            try {
              pty.proc.kill(9);
            } catch {
              pty.abort.abort();
            }
          }
        } catch {
          // ignore malformed control message
        }
      } else {
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(event.data as ArrayBuffer);
        void pty.stdinWriter.write(bytes).catch(() => {});
      }
    });

    server.addEventListener("close", () => {
      pty.listeners.delete(listener);
    });

    return upgradeResponse(client, new Headers({ "X-Sbox-Pty-Id": pty.id }));
  }
}
