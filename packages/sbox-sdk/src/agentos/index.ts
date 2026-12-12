/**
 * `sbox-sdk/agentos` — adapter for Rivet agentOS in embedded mode
 * (`AgentOs.create()` from `@rivet-dev/agentos-core`).
 *
 * agentOS boots a VM inside your Node process: a lightweight kernel with a
 * WebAssembly + V8 userland (bash, coreutils, node, python). There is no
 * Docker daemon, no cloud account and no credentials. It is not a real Linux
 * kernel: no inotify, no termios, no arbitrary native binaries, and guest
 * servers listen on VM-local ports that are never bound on the host.
 *
 * Commands run as `sh -c` processes with native cwd/env, streamed output,
 * stdin, signals and real exit codes. Code runs in agentOS's python,
 * javascript and typescript runtimes, with persistent contexts. Snapshots are
 * filesystem exports held by this provider instance; `fromSnapshot` and
 * `fork` boot new VMs with the export as their root layer.
 *
 * VMs live only as long as this process and provider instance, so `list`,
 * `connect` and `getOrCreate` see the VMs this provider created.
 *
 * Requires the optional peer dependency `@rivet-dev/agentos-core` (0.4.x),
 * Node >= 22, and a platform Rivet ships a sidecar for (macOS, Linux glibc;
 * x64/arm64).
 */

import type {
  AgentOs,
  AgentOsLimits,
  AgentOsOptions as AgentOsCoreOptions,
  ExecutionSignal,
  MountConfig,
  NetworkPermissions,
  PatternPermissionRule,
  Permissions,
  ProcessExit,
  RootSnapshotExport,
  SoftwareInput,
  VirtualStat,
} from "@rivet-dev/agentos-core";

import { AsyncQueue, SandboxError } from "../adapter/index.js";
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
  FileBody,
  FileInfo,
  KernelContext,
  ListFilter,
  OutputEvent,
  ProcessInfo,
  PtyOptions,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SnapshotOptions,
  SnapshotRef,
} from "../adapter/index.js";
import { loadSdk as loadProviderSdk } from "../internal/sdk-versions.js";

/** `AgentOs.create()` options other than the ones this adapter manages. */
export type AgentOsVmOptions = Omit<
  AgentOsCoreOptions,
  "software" | "defaultSoftware" | "mounts" | "limits" | "permissions"
>;

export interface AgentOsAdapterOptions {
  /**
   * Extra software for every VM: registry packages (`{ registry: "git" }`),
   * trusted local `.aospkg` paths, or package descriptors.
   */
  software?: SoftwareInput[];
  /**
   * Include agentOS's default bundle (sh, bash, coreutils and the standard
   * CLI tools). agentOS default: true.
   */
  defaultSoftware?: boolean;
  /** Filesystems to mount in every VM (`hostDirMount`, `nodeModulesMount`, ...). */
  mounts?: MountConfig[];
  /** agentOS runtime limits. `spec.resources.diskMB` overrides the filesystem cap. */
  limits?: AgentOsLimits;
  /**
   * Base permission tree. `spec.network` replaces its `network` scope. By
   * default agentOS only lets the guest reach its own service allowlist.
   */
  permissions?: Permissions;
  /** Any other `AgentOs.create()` option (`sidecar`, `database`, ...). */
  vm?: AgentOsVmOptions;
  /** Largest filesystem snapshot to export, in bytes. Default 256 MiB. */
  snapshotMaxBytes?: number;
}

export const AGENTOS_CAPS = {
  background: "native",
  codeInterpreter: "native",
  // agentOS 0.4 sets permissions at creation only; `spec.network` is honored.
  egressControl: "unsupported",
  // VM-local listeners only: no host ports, no public URLs.
  exposePort: "unsupported",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "emulated",
  gpu: "unsupported",
  killProcess: "native",
  // The provider's own registry: VMs live in this process.
  list: "emulated",
  metrics: "unsupported",
  pause: "unsupported",
  privatePreview: "unsupported",
  // Possible through `raw().fetch(port, request)`, but the SDK reaches
  // proxyFetch only via `sandbox.ports`, which needs exposePort.
  proxiedFetch: "unsupported",
  pty: "native",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "native",
  stdin: "native",
  stop: "unsupported",
  streaming: "native",
  templateBuild: "unsupported",
  volumes: "unsupported",
} as const satisfies CapabilityMap;

export type AgentOsCaps = typeof AGENTOS_CAPS;

const AGENTOS_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: false,
  preservesMemoryOnPause: false,
  previewBrowserAuth: false,
  previewModel: "none",
  resumeChangesId: false,
  templateSources: [],
  // VMs live in this provider's in-process registry and creates are tracked
  // by idempotency key from the moment they start, so a retry (even one
  // racing the first attempt) gets the same VM. A failed AgentOs.create()
  // tears its own VM down before rejecting, so there is nothing to orphan.
  idempotency: "exact",
  // Guest servers stay VM-local; create() rejects spec.ports.
  limits: { maxPorts: 0 },
  specSupport: {
    // Becomes the runtime's maxFilesystemBytes cap, not a provisioned disk.
    diskMB: "approximate",
    gpu: "rejected",
    idleTimeoutMs: "rejected",
    maxAgeMs: "rejected",
    memoryMB: "rejected",
    shmMB: "rejected",
    vcpus: "rejected",
  },
};

/** `sandbox.raw()` is the agentOS VM. */
export type AgentOsRaw = AgentOs;

const PROVIDER = "agentos";
const PKG = "@rivet-dev/agentos-core";
const DEFAULT_SNAPSHOT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_SHELL = "bash";
const USER_UNSUPPORTED =
  "agentOS runs every command as the VM user (agentos); per-command user is unsupported";
/** How long destroy() waits for killed processes before disposing. */
const PROCESS_STOP_GRACE_MS = 1000;

const SIGNALS: readonly ExecutionSignal[] = [
  "SIGHUP",
  "SIGINT",
  "SIGQUIT",
  "SIGTERM",
  "SIGKILL",
  "SIGSTOP",
  "SIGCONT",
  "SIGUSR1",
  "SIGUSR2",
];

/** Signal numbers, for exit codes of signalled processes (128 + n). */
const SIGNAL_NUMBERS: Record<ExecutionSignal, number> = {
  SIGCONT: 18,
  SIGHUP: 1,
  SIGINT: 2,
  SIGKILL: 9,
  SIGQUIT: 3,
  SIGSTOP: 19,
  SIGTERM: 15,
  SIGUSR1: 10,
  SIGUSR2: 12,
};

/**
 * Listen and loopback rules agentOS documents for custom network rule sets:
 * a rule set replaces the whole scope, so these must be restated.
 */
const LOCAL_NETWORK_RULES: readonly PatternPermissionRule[] = [
  { mode: "allow", operations: ["listen"], patterns: ["tcp://**", "unix:**"] },
  {
    mode: "allow",
    operations: ["http"],
    patterns: [
      "tcp://127.0.0.1:*",
      "tcp://localhost:*",
      "tcp://::1:*",
      "unix:**",
    ],
  },
];

const DOMAIN_RE = /^(?:\*\.)?[\w-]+(?:\.[\w-]+)*$/;

// --------------------------------------------------------------------------
// lazy module loader
// --------------------------------------------------------------------------

type Mod = typeof import("@rivet-dev/agentos-core");
let cachedMod: Promise<Mod> | undefined;
function loadAgentOs(): Promise<Mod> {
  cachedMod ??= loadProviderSdk(
    PKG,
    () => import("@rivet-dev/agentos-core")
  ).catch((error: unknown) => {
    cachedMod = undefined;
    if (error instanceof SandboxError) {
      throw error;
    }
    throw new SandboxError(
      "Provider",
      `sbox-sdk/agentos needs the optional peer dependency ${PKG} (npm i ${PKG}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error, provider: PROVIDER, retryable: false }
    );
  });
  return cachedMod;
}

// --------------------------------------------------------------------------
// errors
// --------------------------------------------------------------------------

/** errno → SandboxError code. */
function codeForErrno(errno: string): SandboxError["code"] | undefined {
  switch (errno) {
    case "ENOENT":
    case "ESRCH":
    case "context_not_found": {
      return "NotFound";
    }
    case "EEXIST":
    case "ENOTEMPTY":
    case "EBUSY": {
      return "Conflict";
    }
    case "EACCES":
    case "EPERM":
    case "EROFS":
    case "EISDIR":
    case "ENOTDIR":
    case "EINVAL":
    case "EBADF":
    case "EPIPE":
    case "ENAMETOOLONG": {
      return "Validation";
    }
    case "ETIMEDOUT": {
      return "Timeout";
    }
    case "EAGAIN":
    case "ENOSPC":
    case "EMFILE":
    case "ENFILE":
    case "EFBIG":
    case "E2BIG": {
      return "QuotaExceeded";
    }
    default: {
      return undefined;
    }
  }
}

const ERRNO_RE = /\b(E[A-Z0-9]{2,}|context_not_found)\b/;

interface RejectionDetail {
  code?: unknown;
  errno?: unknown;
  limit_name?: unknown;
  retryable?: unknown;
}

/**
 * Normalize agentOS errors: `SidecarRejectedError` (a typed rejection with an
 * errno-style code), `KernelError`, and sidecar process failures.
 */
export function mapAgentOsError(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) {
    return err;
  }
  if (!(err instanceof Error)) {
    return undefined;
  }
  const opts = { cause: err, provider: PROVIDER };
  switch (err.name) {
    case "AbortError":
    case "TimeoutError": {
      return new SandboxError("Timeout", err.message, opts);
    }
    case "SidecarSilenceTimeout": {
      return new SandboxError("Timeout", err.message, {
        ...opts,
        retryable: true,
      });
    }
    case "SidecarProcessExited":
    case "SidecarProcessError":
    case "SidecarEventBufferOverflow": {
      return new SandboxError("Provider", err.message, {
        ...opts,
        retryable: true,
      });
    }
    case "SidecarFrameTooLarge": {
      return new SandboxError("QuotaExceeded", err.message, {
        ...opts,
        retryable: false,
      });
    }
    case "SidecarRejectedError": {
      const detail = ((err as { detail?: RejectionDetail }).detail ??
        {}) as RejectionDetail;
      if (typeof detail.limit_name === "string" && detail.limit_name) {
        return new SandboxError("QuotaExceeded", err.message, {
          ...opts,
          retryable: detail.retryable === true,
        });
      }
      if (/ADMISSION_CLOSED|VM_DISPOSED|vm is disposed/i.test(err.message)) {
        return new SandboxError("NotFound", err.message, opts);
      }
      const candidates = [detail.errno, detail.code].filter(
        (c): c is string => typeof c === "string"
      );
      const fromMessage = ERRNO_RE.exec(err.message)?.[1];
      if (fromMessage) {
        candidates.push(fromMessage);
      }
      for (const c of candidates) {
        const code = codeForErrno(c);
        if (code) {
          return new SandboxError(code, err.message, opts);
        }
      }
      return new SandboxError("Provider", err.message, {
        ...opts,
        retryable: detail.retryable === true,
      });
    }
    case "KernelError": {
      const errno = (err as { code?: unknown }).code;
      const code = typeof errno === "string" ? codeForErrno(errno) : undefined;
      return new SandboxError(code ?? "Provider", err.message, opts);
    }
    default: {
      return undefined;
    }
  }
}

function wrap(err: unknown): SandboxError {
  return mapAgentOsError(err) ?? SandboxError.wrap(err, PROVIDER);
}

function validation(message: string): SandboxError {
  return new SandboxError("Validation", message, { provider: PROVIDER });
}

function notFound(message: string): SandboxError {
  return new SandboxError("NotFound", message, { provider: PROVIDER });
}

// --------------------------------------------------------------------------
// pure mappers (exported for tests)
// --------------------------------------------------------------------------

function patternsFor(domain: string): string[] {
  if (!DOMAIN_RE.test(domain)) {
    throw validation(
      `agentOS matches host names only; ${JSON.stringify(domain)} is not one`
    );
  }
  return [`dns://${domain}`, `tcp://${domain}:*`];
}

/** EgressPolicy → agentOS `permissions.network`. */
export function toNetworkPermissions(policy: EgressPolicy): NetworkPermissions {
  if (policy.inject?.length) {
    throw validation(
      "agentOS has no egress proxy; credential injection (network.inject) is unsupported"
    );
  }
  if (policy.cidrs?.length || policy.deny?.cidrs?.length) {
    throw validation(
      "agentOS network rules match host names; CIDR rules are unsupported"
    );
  }
  switch (policy.mode) {
    case "allow-all": {
      const denied = policy.deny?.domains ?? [];
      if (denied.length === 0) {
        return "allow";
      }
      return {
        default: "allow",
        rules: [
          {
            mode: "deny",
            operations: ["*"],
            patterns: denied.flatMap(patternsFor),
          },
        ],
      };
    }
    case "block-all": {
      return "deny";
    }
    case "allow-list": {
      if (policy.deny?.domains?.length) {
        throw validation(
          "remove deny.domains from an allow-list; everything not listed is already denied"
        );
      }
      const allowed = (policy.domains ?? []).flatMap(patternsFor);
      return {
        default: "deny",
        rules: [
          ...LOCAL_NETWORK_RULES,
          ...(allowed.length > 0
            ? [{ mode: "allow" as const, operations: ["*"], patterns: allowed }]
            : []),
        ],
      };
    }
    default: {
      throw validation(`unknown egress mode ${String(policy.mode)}`);
    }
  }
}

/** Code language hint → agentOS runtime. */
export function toCodeLanguage(
  language: string | undefined
): "python" | "javascript" | "typescript" {
  switch ((language ?? "python").toLowerCase()) {
    case "python":
    case "python3":
    case "py": {
      return "python";
    }
    case "js":
    case "javascript":
    case "node": {
      return "javascript";
    }
    case "ts":
    case "typescript": {
      return "typescript";
    }
    default: {
      throw validation(
        `agentOS runs python, javascript and typescript code (got ${JSON.stringify(language)})`
      );
    }
  }
}

/** Signal name (`TERM`, `SIGTERM`, `sigterm`) → agentOS signal. */
export function toSignal(signal: string | undefined): ExecutionSignal {
  const s = (signal ?? "SIGKILL").trim().toUpperCase();
  const name = (s.startsWith("SIG") ? s : `SIG${s}`) as ExecutionSignal;
  if (!SIGNALS.includes(name)) {
    throw validation(
      `agentOS sends ${SIGNALS.join(", ")} (got ${JSON.stringify(signal)})`
    );
  }
  return name;
}

/** agentOS process exit → shell-style exit code. */
export function exitCodeOf(exit: ProcessExit): number {
  if (typeof exit.exitCode === "number") {
    return exit.exitCode;
  }
  if (exit.signal) {
    return 128 + SIGNAL_NUMBERS[exit.signal];
  }
  return exit.outcome === "exited" ? 0 : 1;
}

export interface VmPlan {
  /** Options for `AgentOs.create()`. */
  options: AgentOsCoreOptions;
  /** Applied to every command, spawn and terminal. */
  env: Record<string, string>;
}

/**
 * ResolvedSandboxSpec → `AgentOs.create()` options. Throws Validation for
 * anything agentOS can't honor, before a VM is booted.
 */
export function toVmPlan(
  spec: ResolvedSandboxSpec,
  opts: AgentOsAdapterOptions,
  snapshot?: RootSnapshotExport
): VmPlan {
  if (spec.template !== undefined || spec.templateRef) {
    throw validation(
      "agentOS has no images or templates; add software with the `software` option or boot from a snapshot"
    );
  }
  if (spec.volumes?.length) {
    throw validation(
      "agentOS has no attachable volumes; mount filesystems with the `mounts` option"
    );
  }
  if (spec.region) {
    throw validation("agentOS runs in this process; it has no regions");
  }
  if (spec.ports?.length) {
    throw validation(
      "agentOS can't publish ports: guest servers stay VM-local (reach them with raw().fetch(port, request))"
    );
  }
  const lc = spec.lifecycle;
  if (
    lc?.maxAgeMs !== undefined ||
    lc?.idleTimeoutMs !== undefined ||
    lc?.onIdle !== undefined ||
    spec.ttlMs !== undefined ||
    spec.onIdle !== undefined
  ) {
    throw validation(
      "agentOS VMs have no TTL or idle policy; they live until destroy() or process exit"
    );
  }
  const r = spec.resources;
  if (r?.gpu || r?.gpuCount) {
    throw validation("agentOS has no GPUs");
  }
  if (
    r?.vcpus !== undefined ||
    r?.memoryMB !== undefined ||
    r?.shmMB !== undefined
  ) {
    throw validation(
      "agentOS has no VM sizes; tune runtime caps with the `limits` option (only resources.diskMB is mapped)"
    );
  }
  const env: Record<string, string> = { ...spec.env };
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress") {
      throw validation(
        `agentOS has no egress proxy; secret '${secret.name}' can't be injected`
      );
    }
    if (secret.value === undefined) {
      throw validation(
        `agentOS has no secret store; pass secret '${secret.name}' with an inline value`
      );
    }
    env[secret.envVar ?? secret.name] = secret.value;
  }
  let limits = opts.limits;
  if (r?.diskMB !== undefined) {
    limits = {
      ...limits,
      resources: {
        ...limits?.resources,
        maxFilesystemBytes: Math.floor(r.diskMB * 1024 * 1024),
      },
    };
  }
  let permissions = opts.permissions;
  if (spec.network) {
    permissions = {
      ...permissions,
      network: toNetworkPermissions(spec.network),
    };
  }
  const base: AgentOsVmOptions = { ...opts.vm };
  if (snapshot) {
    const root = base.rootFilesystem;
    if (root && root.type === "native") {
      throw validation(
        "snapshots boot as an overlay root; drop the native vm.rootFilesystem to use fromSnapshot or fork"
      );
    }
    base.rootFilesystem = {
      ...root,
      // The export holds the whole tree, so the stock base layer would only
      // resurrect files the snapshot had deleted.
      disableDefaultBaseLayer: true,
      lowers: [snapshot],
    };
  }
  return {
    env,
    options: {
      ...base,
      ...(opts.software ? { software: opts.software } : {}),
      ...(opts.defaultSoftware === undefined
        ? {}
        : { defaultSoftware: opts.defaultSoftware }),
      ...(opts.mounts ? { mounts: opts.mounts } : {}),
      ...(limits ? { limits } : {}),
      ...(permissions ? { permissions } : {}),
    },
  };
}

function toFileInfo(path: string, s: VirtualStat): FileInfo {
  return {
    mtime: new Date(s.mtimeMs),
    path,
    size: s.size,
    type: s.isDirectory ? "dir" : s.isSymbolicLink ? "symlink" : "file",
  };
}

async function toBytes(body: FileBody): Promise<Uint8Array> {
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function randomId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** A failed stream: the command never ran. */
function failedProcess(id: string, error: SandboxError): DriverProcess {
  const q = new AsyncQueue<OutputEvent>();
  q.fail(error);
  return {
    [Symbol.asyncIterator]: () => q.iterator(),
    id,
    async kill() {
      // nothing is running
    },
    pid: Promise.resolve(id),
  };
}

/** Last `SomethingError: message` line of a traceback or stack. */
function parseError(
  stderr: string,
  fallback: string
): { name: string; value: string } {
  const lines = stderr.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(\w*(?:Error|Exception|Interrupt))\b:?\s*(.*)$/.exec(
      lines[i]?.trim() ?? ""
    );
    if (m) {
      return { name: m[1] ?? "Error", value: m[2] ?? "" };
    }
  }
  return { name: "Error", value: lines.at(-1) || fallback };
}

// --------------------------------------------------------------------------
// VM registry
// --------------------------------------------------------------------------

interface ProcEntry {
  cmd: string;
  exec: DriverExec;
  /** Settles when the process has exited (or failed). */
  done: Promise<void>;
}

interface VmEntry {
  readonly id: string;
  readonly name?: string;
  readonly metadata: Record<string, string>;
  readonly createdAt: Date;
  readonly vm: AgentOs;
  readonly plan: VmPlan;
  /** Spawned (background) processes, by guest pid. */
  readonly procs: Map<string, ProcEntry>;
  /** Every running process the adapter started, exec included. */
  readonly live: Set<ProcEntry>;
  /** Code contexts created through the adapter. */
  readonly contexts: Map<string, { language: string; cwd?: string }>;
  disposed: boolean;
}

interface StoredSnapshot {
  ref: SnapshotRef;
  data: RootSnapshotExport;
  sourceId: string;
}

// --------------------------------------------------------------------------
// processes
// --------------------------------------------------------------------------

/**
 * Run `sh -c cmd` as a guest process and bridge it into the core's event
 * stream. Output arrives through spawn callbacks; the exit through `wait`.
 */
function startProcess(
  entry: VmEntry,
  cmd: string,
  opts: ExecOptions,
  track: boolean
): DriverExec & { ready: Promise<string> } {
  const { vm } = entry;
  const q = new AsyncQueue<OutputEvent>();
  const outDec = new TextDecoder();
  const errDec = new TextDecoder();
  let settled = false;
  /** The guest reported an exit (the stream may already be settled). */
  let exited = false;
  let pid: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach = (): void => undefined;
  let markDone = (): void => undefined;
  const done = new Promise<void>((res) => {
    markDone = res;
  });

  const finish = (
    ev: { exit: ProcessExit } | { error: SandboxError }
  ): void => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    detach();
    markDone();
    entry.live.delete(record);
    if (pid !== undefined) {
      entry.procs.delete(String(pid));
    }
    const tailOut = outDec.decode();
    const tailErr = errDec.decode();
    if (tailOut) {
      q.push({ data: tailOut, type: "stdout" });
    }
    if (tailErr) {
      q.push({ data: tailErr, type: "stderr" });
    }
    if ("error" in ev) {
      q.fail(ev.error);
      return;
    }
    q.push({
      exitCode: exitCodeOf(ev.exit),
      type: "exit",
      ...(ev.exit.signal ? { signal: ev.exit.signal } : {}),
    });
    q.close();
  };

  const env = { ...entry.plan.env, ...opts.env };
  const spawned = vm.process.spawn("sh", ["-c", cmd], {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    onStderr: (chunk) => {
      const data = errDec.decode(chunk, { stream: true });
      if (data) {
        q.push({ data, type: "stderr" });
      }
    },
    onStdout: (chunk) => {
      const data = outDec.decode(chunk, { stream: true });
      if (data) {
        q.push({ data, type: "stdout" });
      }
    },
  });

  /** Signal the guest process unless it has already exited. */
  const signalProcess = async (sig: ExecutionSignal): Promise<void> => {
    const p = await ready.catch(() => undefined);
    if (p === undefined || exited) {
      return;
    }
    try {
      await vm.process.signal(Number(p), sig);
    } catch (error) {
      // Already gone: its exit is (or will be) on the stream.
      if (wrap(error).code !== "NotFound") {
        throw wrap(error);
      }
    }
  };

  const ready = spawned.then((d) => {
    pid = d.pid;
    return String(d.pid);
  });

  const self = {
    [Symbol.asyncIterator]: () => q.iterator(),
    async closeStdin() {
      try {
        const p = Number(await ready);
        if (!settled) {
          await vm.process.closeStdin(p);
        }
      } catch (error) {
        throw wrap(error);
      }
    },
    async kill(signal?: string) {
      await signalProcess(toSignal(signal));
    },
    pid: ready,
    ready,
    async writeStdin(data: Uint8Array) {
      try {
        await vm.process.writeStdin(Number(await ready), data);
      } catch (error) {
        throw wrap(error);
      }
    },
  };

  const record: ProcEntry = { cmd, done, exec: self };
  entry.live.add(record);

  void (async () => {
    let id: string;
    try {
      id = await ready;
    } catch (error) {
      finish({ error: wrap(error) });
      return;
    }
    if (track && !settled) {
      entry.procs.set(id, record);
    }
    try {
      const exit = await vm.process.wait(Number(id));
      exited = true;
      // Let output callbacks queued with the exit land first.
      await new Promise((res) => setTimeout(res, 0));
      if (exit.outcome === "timed_out") {
        finish({
          // The command text stays out of the message: it may carry secrets.
          error: new SandboxError("Timeout", "command timed out", {
            provider: PROVIDER,
            timedOut: true,
          }),
        });
      } else {
        finish({ exit });
      }
    } catch (error) {
      finish({ error: wrap(error) });
    }
  })();

  // spawn() takes timeoutMs but doesn't enforce it, so enforce it here.
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
    const ms = opts.timeoutMs;
    timer = setTimeout(() => {
      void signalProcess("SIGKILL").catch(() => undefined);
      finish({
        error: new SandboxError("Timeout", `command timed out after ${ms}ms`, {
          provider: PROVIDER,
          timedOut: true,
        }),
      });
    }, ms);
    timer.unref?.();
  }
  const { signal } = opts;
  if (signal) {
    const onAbort = (): void =>
      void signalProcess("SIGKILL").catch(() => undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    detach = () => signal.removeEventListener("abort", onAbort);
  }
  return self;
}

// --------------------------------------------------------------------------
// provider
// --------------------------------------------------------------------------

/** Rivet agentOS (embedded) provider. */
export function agentos(
  opts: AgentOsAdapterOptions = {}
): SandboxProvider<AgentOsCaps, AgentOsRaw> {
  const entries = new Map<string, VmEntry>();
  const snapshots = new Map<string, StoredSnapshot>();
  /** In-flight creates by name, so concurrent getOrCreate calls converge. */
  const pendingByName = new Map<string, Promise<VmEntry>>();
  /** Idempotency key → VM id, so a retried create reuses the first VM. */
  const byKey = new Map<string, string>();
  /** In-flight creates by idempotency key, so a racing retry joins the first. */
  const pendingByKey = new Map<string, Promise<VmEntry>>();
  const snapshotMaxBytes = opts.snapshotMaxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;

  const findByName = (name: string): VmEntry | undefined => {
    for (const e of entries.values()) {
      if (e.name === name && !e.disposed) {
        return e;
      }
    }
    return undefined;
  };

  const snapshotData = (id: string): RootSnapshotExport => {
    const s = snapshots.get(id);
    if (!s) {
      throw notFound(
        `no agentOS snapshot ${id} in this provider (snapshots live in memory)`
      );
    }
    return s.data;
  };

  const boot = async (
    plan: VmPlan,
    init: { name?: string; metadata?: Record<string, string> }
  ): Promise<VmEntry> => {
    const { AgentOs: Vm } = await loadAgentOs();
    let vm: AgentOs;
    try {
      vm = await Vm.create(plan.options);
    } catch (error) {
      throw wrap(error);
    }
    const entry: VmEntry = {
      contexts: new Map(),
      createdAt: new Date(),
      disposed: false,
      id: randomId("aos"),
      metadata: { ...init.metadata },
      plan,
      live: new Set(),
      procs: new Map(),
      vm,
      ...(init.name ? { name: init.name } : {}),
    };
    entries.set(entry.id, entry);
    return entry;
  };

  const createEntry = (spec: ResolvedSandboxSpec): Promise<VmEntry> => {
    const plan = toVmPlan(
      spec,
      opts,
      spec.fromSnapshot ? snapshotData(spec.fromSnapshot) : undefined
    );
    return boot(plan, {
      ...(spec.name ? { name: spec.name } : {}),
      ...(spec.metadata ? { metadata: spec.metadata } : {}),
    });
  };

  const disposeEntry = async (entry: VmEntry): Promise<void> => {
    if (entry.disposed) {
      return;
    }
    entry.disposed = true;
    entries.delete(entry.id);
    // Stop what we started first: agentOS logs every process it has to
    // finalize during dispose.
    const running = [...entry.live];
    if (running.length > 0) {
      for (const p of running) {
        void p.exec.kill("SIGKILL").catch(() => undefined);
      }
      await Promise.race([
        Promise.allSettled(running.map((p) => p.done)),
        new Promise((res) => setTimeout(res, PROCESS_STOP_GRACE_MS).unref?.()),
      ]);
    }
    try {
      await entry.vm.dispose();
    } catch (error) {
      const mapped = wrap(error);
      if (mapped.code !== "NotFound") {
        throw mapped;
      }
    }
  };

  const exportFs = async (entry: VmEntry): Promise<RootSnapshotExport> =>
    entry.vm.filesystem.export({ maxBytes: snapshotMaxBytes });

  const makeHandle = (entry: VmEntry): DriverHandle<AgentOsRaw> => {
    const { vm } = entry;
    let ptyCounter = 0;
    let ctxCounter = 0;

    const alive = (): void => {
      if (entry.disposed) {
        throw notFound(`agentOS sandbox ${entry.id} was destroyed`);
      }
    };

    /** Run an agentOS call, mapping its errors (and refusing dead VMs). */
    const call = async <T>(fn: () => Promise<T>): Promise<T> => {
      alive();
      try {
        return await fn();
      } catch (error) {
        throw wrap(error);
      }
    };

    const handle: DriverHandle<AgentOsRaw> = {
      async createContext(copts): Promise<KernelContext> {
        const language = toCodeLanguage(copts.language);
        const id = `ctx-${++ctxCounter}-${Math.random().toString(36).slice(2, 8)}`;
        await call(() => vm.createContext(id));
        entry.contexts.set(id, {
          language,
          ...(copts.cwd ? { cwd: copts.cwd } : {}),
        });
        return { id, language };
      },
      async createPty(popts: PtyOptions): Promise<DriverPty> {
        if (popts.user) {
          throw validation(
            "agentOS runs terminals as the VM user (agentos); per-PTY user is unsupported"
          );
        }
        alive();
        const env = { ...entry.plan.env, ...popts.env };
        const out = new AsyncQueue<Uint8Array>();
        let shellId: string;
        try {
          ({ shellId } = vm.terminal.open({
            ...(popts.cmd
              ? { args: ["-c", popts.cmd], command: "sh" }
              : { command: DEFAULT_SHELL }),
            ...(Object.keys(env).length > 0 ? { env } : {}),
            ...(popts.cwd ? { cwd: popts.cwd } : {}),
            ...(popts.cols ? { cols: popts.cols } : {}),
            ...(popts.rows ? { rows: popts.rows } : {}),
          }));
        } catch (error) {
          throw wrap(error);
        }
        const unsubscribe = vm.onShellData(shellId, (e) =>
          out.push(new Uint8Array(e.data))
        );
        const exited = vm.terminal.wait(shellId).then(
          (code) => {
            unsubscribe();
            out.close();
            return code;
          },
          (error: unknown) => {
            unsubscribe();
            const mapped = wrap(error);
            out.fail(mapped);
            throw mapped;
          }
        );
        exited.catch(() => {
          /* surfaced through output and wait() */
        });
        return {
          id: `pty-${++ptyCounter}-${shellId}`,
          async kill() {
            if (entry.disposed) {
              return;
            }
            try {
              vm.terminal.close(shellId);
            } catch (error) {
              // Already closed: its exit is (or will be) on wait().
              if (wrap(error).code !== "NotFound") {
                throw wrap(error);
              }
            }
          },
          output: { [Symbol.asyncIterator]: () => out.iterator() },
          async resize(cols: number, rows: number) {
            await call(async () => vm.terminal.resize(shellId, cols, rows));
          },
          wait: () => exited,
          async write(data: Uint8Array) {
            await call(() => vm.terminal.write(shellId, data));
          },
        };
      },
      async deleteSnapshot(ref: string) {
        if (!snapshots.delete(ref)) {
          throw notFound(`no agentOS snapshot ${ref}`);
        }
      },
      async destroy() {
        await disposeEntry(entry);
      },
      exec: (cmd: string, execOpts: ExecOptions): DriverExec => {
        if (entry.disposed) {
          return failedProcess(
            "exec",
            notFound(`agentOS sandbox ${entry.id} was destroyed`)
          );
        }
        if (execOpts.user) {
          return failedProcess("exec", validation(USER_UNSUPPORTED));
        }
        if (execOpts.signal?.aborted) {
          return failedProcess(
            "exec",
            new SandboxError("Provider", "command aborted before it started", {
              aborted: true,
              provider: PROVIDER,
              retryable: false,
            })
          );
        }
        return startProcess(entry, cmd, execOpts, false);
      },
      async fork(count: number): Promise<DriverHandle<AgentOsRaw>[]> {
        const data = await call(() => exportFs(entry));
        const plan = toVmPlan({}, opts, data);
        // Children keep the parent's environment and network policy.
        const childPlan: VmPlan = {
          env: { ...entry.plan.env },
          options: {
            ...plan.options,
            ...(entry.plan.options.permissions
              ? { permissions: entry.plan.options.permissions }
              : {}),
            ...(entry.plan.options.limits
              ? { limits: entry.plan.options.limits }
              : {}),
          },
        };
        const settled = await Promise.allSettled(
          Array.from({ length: count }, () => boot(childPlan, {}))
        );
        const failed = settled.find((r) => r.status === "rejected");
        if (failed) {
          await Promise.allSettled(
            settled.map((r) =>
              r.status === "fulfilled" ? disposeEntry(r.value) : undefined
            )
          );
          throw wrap(failed.reason);
        }
        return settled.map((r) =>
          makeHandle((r as PromiseFulfilledResult<VmEntry>).value)
        );
      },
      async getInfo(): Promise<SandboxInfo> {
        alive();
        return infoOf(entry);
      },
      id: entry.id,
      async killProcess(processId: string, signal: string | undefined) {
        alive();
        const local = entry.procs.get(processId);
        if (!local) {
          throw notFound(`no running process ${processId} in ${entry.id}`);
        }
        await local.exec.kill(signal);
      },
      async listDir(path: string): Promise<DirEntry[]> {
        const list = await call(() => vm.filesystem.readdirEntries(path));
        return list.map((e) => ({
          name: e.name,
          path: joinPath(path, e.name),
          type: e.isDirectory ? "dir" : e.isSymbolicLink ? "symlink" : "file",
        }));
      },
      async listProcesses(): Promise<ProcessInfo[]> {
        alive();
        return [...entry.procs.entries()].map(([id, p]) => ({
          cmd: p.cmd,
          id,
        }));
      },
      async listSnapshots(): Promise<SnapshotRef[]> {
        return [...snapshots.values()]
          .filter((s) => s.sourceId === entry.id)
          .map((s) => s.ref);
      },
      async mkdir(path: string, recursive: boolean) {
        await call(() => vm.filesystem.mkdir(path, { recursive }));
      },
      ...(entry.name ? { name: entry.name } : {}),
      raw: vm,
      async readFile(path: string): Promise<Uint8Array> {
        return call(() => vm.filesystem.readFile(path));
      },
      async remove(path: string, recursive: boolean) {
        try {
          await call(() => vm.filesystem.remove(path, { recursive }));
        } catch (error) {
          if (
            !(error instanceof SandboxError && error.code === "NotFound") ||
            entry.disposed
          ) {
            throw error;
          }
        }
      },
      async rename(from: string, to: string) {
        await call(() => vm.filesystem.move(from, to));
      },
      async runCode(code, ropts): Promise<CodeExecution> {
        const context = ropts.context
          ? entry.contexts.get(ropts.context.id)
          : undefined;
        if (ropts.context && !context) {
          throw notFound(`no code context ${ropts.context.id} in ${entry.id}`);
        }
        const language = toCodeLanguage(context?.language ?? ropts.language);
        const outDec = new TextDecoder();
        const errDec = new TextDecoder();
        const env = entry.plan.env;
        const options = {
          ...(ropts.context ? { contextId: ropts.context.id } : {}),
          ...(context?.cwd ? { cwd: context.cwd } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          onStderr: (chunk: Uint8Array) => {
            const s = errDec.decode(chunk, { stream: true });
            if (s) {
              ropts.onStderr?.(s);
            }
          },
          onStdout: (chunk: Uint8Array) => {
            const s = outDec.decode(chunk, { stream: true });
            if (s) {
              ropts.onStdout?.(s);
            }
          },
          output: { capture: "all" as const },
        };
        const result = await call(() => {
          switch (language) {
            case "python": {
              return vm.python.execute(code, options);
            }
            case "javascript": {
              // CommonJS keeps top-level bindings across calls in a context.
              return vm.javascript.execute(code, {
                ...options,
                ...(ropts.context ? { format: "commonjs" as const } : {}),
              });
            }
            default: {
              return vm.typescript.execute(code, options);
            }
          }
        });
        if (result.outcome === "timed_out") {
          throw new SandboxError("Timeout", "code execution timed out", {
            provider: PROVIDER,
            timedOut: true,
          });
        }
        const stdout = result.stdout ?? "";
        const stderr = result.stderr ?? "";
        const out: CodeExecution = {
          logs: {
            stderr: stderr ? [stderr] : [],
            stdout: stdout ? [stdout] : [],
          },
          results: [],
        };
        if (result.outcome !== "succeeded") {
          const fallback =
            result.error?.message ?? `exit code ${result.exitCode ?? "?"}`;
          out.error = { ...parseError(stderr, fallback), traceback: stderr };
        }
        return out;
      },
      async snapshot(sopts: SnapshotOptions): Promise<SnapshotRef> {
        if (sopts.mode === "memory") {
          throw validation(
            "agentOS snapshots capture the filesystem only (mode 'memory' is unsupported)"
          );
        }
        const data = await call(() => exportFs(entry));
        const ref: SnapshotRef = {
          createdAt: new Date(),
          id: randomId("aos-snap"),
          includesMemory: false,
          provider: PROVIDER,
          raw: data,
          ...(sopts.name ? { name: sopts.name } : {}),
        };
        snapshots.set(ref.id, { data, ref, sourceId: entry.id });
        return ref;
      },
      spawn: async (cmd: string, execOpts: ExecOptions) => {
        alive();
        if (execOpts.user) {
          throw validation(USER_UNSUPPORTED);
        }
        if (execOpts.signal?.aborted) {
          return failedProcess(
            "spawn",
            new SandboxError("Provider", "command aborted before it started", {
              aborted: true,
              provider: PROVIDER,
              retryable: false,
            })
          );
        }
        const proc = startProcess(entry, cmd, execOpts, true);
        const id = await proc.ready.catch((error: unknown) => {
          throw wrap(error);
        });
        return { ...proc, id };
      },
      async stat(path: string): Promise<FileInfo> {
        return toFileInfo(path, await call(() => vm.filesystem.stat(path)));
      },
      async upload(path: string, data: FileBody) {
        const bytes = await toBytes(data);
        await call(() => vm.filesystem.writeFile(path, bytes));
      },
      async writeFile(path: string, data: Uint8Array) {
        await call(() => vm.filesystem.writeFile(path, data));
      },
    };
    return handle;
  };

  const infoOf = (entry: VmEntry): SandboxInfo => ({
    createdAt: entry.createdAt,
    id: entry.id,
    metadata: { ...entry.metadata },
    ...(entry.name ? { name: entry.name } : {}),
    provider: PROVIDER,
    raw: entry.vm,
    state: "running",
  });

  const lookup = (id: string): VmEntry => {
    const entry = entries.get(id);
    if (!entry || entry.disposed) {
      throw notFound(
        `no agentOS sandbox ${id} in this provider (VMs live in the process that created them)`
      );
    }
    return entry;
  };

  const getOrCreateEntry = async (
    spec: ResolvedSandboxSpec & { name: string }
  ): Promise<VmEntry> => {
    const existing = findByName(spec.name);
    if (existing) {
      return existing;
    }
    const pending = pendingByName.get(spec.name);
    if (pending) {
      return pending;
    }
    const p = createEntry(spec).finally(() => pendingByName.delete(spec.name));
    pendingByName.set(spec.name, p);
    return p;
  };

  return {
    capabilities: AGENTOS_CAPS,
    connect(id: string, _ctx: CallContext) {
      return makeHandle(lookup(id));
    },
    async create(spec: ResolvedSandboxSpec, ctx: CallContext) {
      // Validate before booting so bad specs fail fast.
      toVmPlan(spec, opts);
      if (spec.fromSnapshot) {
        snapshotData(spec.fromSnapshot);
      }
      // The key is checked before the name: a retry of a named create must
      // get its own VM back, not a Conflict with it.
      const key = ctx.idempotencyKey;
      if (key) {
        const prior = byKey.get(key);
        const reused = prior ? entries.get(prior) : undefined;
        if (reused && !reused.disposed) {
          return makeHandle(reused);
        }
        byKey.delete(key);
        const pending = pendingByKey.get(key);
        if (pending) {
          return makeHandle(await pending);
        }
      }
      if (
        spec.name &&
        (findByName(spec.name) || pendingByName.has(spec.name))
      ) {
        throw new SandboxError(
          "Conflict",
          `an agentOS sandbox named ${JSON.stringify(spec.name)} already exists`,
          { provider: PROVIDER }
        );
      }
      const started = spec.name
        ? getOrCreateEntry({ ...spec, name: spec.name })
        : createEntry(spec);
      if (!key) {
        return makeHandle(await started);
      }
      const tracked = started
        .then((entry) => {
          byKey.set(key, entry.id);
          return entry;
        })
        .finally(() => pendingByKey.delete(key));
      pendingByKey.set(key, tracked);
      return makeHandle(await tracked);
    },
    async dispose() {
      const all = [...entries.values()];
      await Promise.allSettled(all.map((e) => disposeEntry(e)));
      snapshots.clear();
      byKey.clear();
    },
    flags: AGENTOS_FLAGS,
    async getOrCreate(spec, _ctx) {
      toVmPlan(spec, opts);
      return makeHandle(await getOrCreateEntry(spec));
    },
    async *list(filter: ListFilter | undefined, _ctx: CallContext) {
      let n = 0;
      for (const entry of [...entries.values()]) {
        if (entry.disposed) {
          continue;
        }
        const meta = filter?.metadata ?? {};
        if (!Object.entries(meta).every(([k, v]) => entry.metadata[k] === v)) {
          continue;
        }
        if (filter?.state && filter.state !== "running") {
          continue;
        }
        if (filter?.limit !== undefined && n >= filter.limit) {
          return;
        }
        n++;
        yield infoOf(entry);
      }
    },
    mapError: mapAgentOsError,
    name: PROVIDER,
    async verify(_ctx: CallContext) {
      // No credentials: confirm the runtime package loads.
      await loadAgentOs();
      return undefined;
    },
  };
}
