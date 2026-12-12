/**
 * `sbox-sdk/agent37` — adapter for Agent37 Cloud (https://www.agent37.com):
 * persistent, always-on sandboxes ("instances") that sleep when idle. There is
 * no TypeScript SDK, so this adapter speaks the REST API through the small
 * typed client in `./client.ts` (pure `fetch`, runs anywhere the core does).
 *
 * - Control plane: `https://api.agent37.com/v1` with `Authorization: Bearer`.
 *   Exec runs on the instance's own host, `https://sandbox.agent37.app/v1`,
 *   with the same key as `X-Agent37-Key`.
 * - exec is buffered (`{ exit_code, stdout, stderr, truncated }`, 512 KB per
 *   stream) and has no per-call cwd/env, so the core folds those into a
 *   wrapper (`perCommandEnvCwd: false`). Each command carries a unique `$0`
 *   marker so `kill()` and timeouts can find and SIGKILL its process tree.
 * - Files move over exec as base64 chunks: the instance-URL files API only
 *   exists on agent templates, not on the default `agent37-base`.
 * - `pause()` is Agent37's sleep (memory checkpointed, disk-only billing),
 *   `stop()` halts the container (disk kept), `resume()` is `start`.
 * - `snapshot()` saves the disk as a workspace template; boot it again with
 *   `create({ fromSnapshot })`. `fork()` copies the disk into a new instance.
 * - Previews: every port is already reachable at
 *   `https://{id}-{port}.agent37.app` with `X-Agent37-Key`. A private preview
 *   is a short-lived signed URL; a public one is a permanent public port.
 */
import {
  assertSecureBaseUrl,
  AsyncQueue,
  base64ToBytes,
  bytesToBase64,
  defineProvider,
  loadTemplateContext,
  SandboxError,
  SBOX_NAME_KEY,
  shellQuote as sq,
  tarContext,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverProcess,
  DriverTemplates,
  EgressPolicy,
  ExecOptions,
  ListFilter,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  SandboxErrorCode,
  SandboxInfo,
  SandboxMetrics,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
  TemplateRef,
  TemplateSpec,
} from "../adapter/index.js";
import {
  Agent37ApiError,
  Agent37Client,
  DEFAULT_PREVIEW_DOMAIN,
} from "./client.js";
import type {
  Agent37CreateInstance,
  Agent37CreateTemplate,
  Agent37ExecResult,
  Agent37Instance,
  Agent37InstanceType,
  Agent37Metrics,
  Agent37Network,
  Agent37Resources,
  Agent37Template,
} from "./client.js";

export { Agent37ApiError, Agent37Client } from "./client.js";
export type * from "./client.js";

export interface Agent37Options {
  /** Workspace key, `sk_live_…`. Default: `process.env.AGENT37_API_KEY`. */
  apiKey?: string;
  /** Template when `spec.template` is unset (Agent37 defaults to `agent37-base`). */
  template?: string;
  /**
   * `default` (shared host, the cheapest), `vm` (own kernel, Docker inside,
   * 2.5x compute) or `performance` (reserved cores, 4x). Default: Agent37's
   * `default`. `eu` and `ap-south` only run `vm` and `performance`.
   */
  instanceType?: Agent37InstanceType;
  /** Default region: `us` (default), `eu` or `ap-south`. */
  region?: string;
  /** Sandbox API base. Default `https://api.agent37.com/v1`. */
  apiUrl?: string;
  /** Exec host. Default `https://sandbox.agent37.app/v1`. */
  sandboxUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  /** Instance/preview URL domain (a custom domain). Default `agent37.app`. */
  previewDomain?: string;
  /** Lifetime of private (signed-URL) previews, 60–604800 s. Default 3600. */
  signedUrlTtlSeconds?: number;
  /** Poll interval for forks, starts, builds and background processes. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Give up waiting for an instance to reach `running` after this. Default 15 min. */
  waitTimeoutMs?: number;
  /**
   * For `templates.build({ source: { image } })` without `startCmd`: replace
   * the image's command with a keep-alive loop so stock images (whose CMD
   * exits) stay up (default true). Set `false` for images that run their own
   * long-lived server.
   */
  keepAlive?: boolean;
  /** Override the transport (testing). Defaults to the client's fetch. */
  fetch?: typeof fetch;
}

export const AGENT37_CAPS = {
  background: "native", // exec `background: true` returns a pid
  codeInterpreter: "unsupported",
  egressControl: "native", // `network` on PATCH, live within seconds
  exposePort: "native",
  filesUpload: "emulated", // base64 over exec; no files API on agent37-base
  filesWatch: "unsupported",
  fork: "native",
  gpu: "unsupported",
  killProcess: "emulated", // `kill` over exec; there is no signal endpoint
  list: "native",
  metrics: "native",
  pause: "native", // sleep: memory checkpointed
  privatePreview: "native", // signed URLs
  proxiedFetch: "native",
  pty: "unsupported",
  region: "native",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native", // disk only, saved as a template
  ssh: "unsupported", // needs your own registered key + the agent37 CLI tunnel
  statefulKernel: "unsupported",
  stdin: "unsupported",
  stop: "native",
  streaming: "unsupported", // exec answers once the command exits
  templateBuild: "native",
  volumes: "unsupported",
} as const satisfies CapabilityMap;

export type Agent37Caps = typeof AGENT37_CAPS;

const AGENT37_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: false, // exec has no cwd/env fields
  preservesDiskOnStop: true,
  preservesMemoryOnPause: true, // usually; a wake that rebuilds boots fresh
  previewBrowserAuth: true, // signed URLs promote to a cookie, WebSockets included
  previewModel: "subdomain",
  templateSources: ["dockerfile", "image"],
  // No native key: a retry lists instances for the key stored in metadata, so
  // a retry racing the first create can still make a second instance.
  idempotency: "best-effort",
  limits: {
    // Whole seconds, clamped to 300-86400 s (longer ones are cut to a day).
    idleTimeoutStepMs: 1000,
    // Public ports per instance; private previews are signed URLs, unlimited.
    maxPorts: 50,
    minIdleTimeoutMs: 300_000,
  },
  // Documented shapes, in vCPU / GB: 2/4, 4/8, 4/16, 4/32 (8/64 on vm and
  // performance instances). Disk is set separately, so presets leave it out.
  sizes: {
    large: { memoryMB: 16 * 1024, vcpus: 4 },
    medium: { memoryMB: 8 * 1024, vcpus: 4 },
    small: { memoryMB: 4 * 1024, vcpus: 2 },
    xlarge: { memoryMB: 32 * 1024, vcpus: 4 },
  },
  specSupport: {
    // Whole GB, minimum 2 GB.
    diskMB: "approximate",
    gpu: "rejected",
    // Maps to auto-sleep (never a stop), clamped to 300-86400 s;
    // onIdle "destroy" adds a 1 h auto-delete.
    idleTimeoutMs: "approximate",
    // No wall-clock lifetime.
    maxAgeMs: "rejected",
    // Rounded up to the next documented shape.
    memoryMB: "approximate",
    shmMB: "ignored",
    vcpus: "approximate",
  },
};

const P = "agent37";
const ENV_KEY = "AGENT37_API_KEY";
const IDEM_KEY = "sbox-idem";
const CACHE_TAG = "sbox-cache:";
/** Raw bytes per read chunk: base64 of it stays well under the 512 KB stdout cap. */
const READ_CHUNK = 256 * 1024;
/**
 * Raw bytes per write chunk. The command reaches `sh -c` as one argv string,
 * which Linux caps at 128 KiB (MAX_ARG_STRLEN), so 90 KiB of payload (120 KiB
 * as base64) leaves room for the script around it.
 */
const WRITE_CHUNK = 90 * 1024;
const NOT_FOUND_EXIT = 44;
const IS_DIR_EXIT = 21;
const TEMPLATE_NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;

/** Documented shapes: [vCPU, GB]. VM/performance add 8 vCPU / 64 GB. */
const SHAPES: readonly (readonly [number, number])[] = [
  [2, 4],
  [4, 8],
  [4, 16],
  [4, 32],
];
const VM_SHAPES = [...SHAPES, [8, 64] as const];

const STATE_MAP: Record<string, SandboxState> = {
  deleted: "destroyed",
  deleting: "destroyed",
  failed: "error",
  provisioning: "creating",
  restarting: "creating",
  running: "running",
  sleeping: "paused",
  starting: "creating",
  stopped: "stopped",
  stopping: "stopped",
  updating: "creating",
  waking: "creating",
};

/** Map an Agent37 instance `status` to a `SandboxState`. */
export function mapAgent37Status(status: string | undefined): SandboxState {
  return STATE_MAP[status ?? ""] ?? "unknown";
}

/** SandboxState -> the Agent37 statuses that produce it (for list filters). */
function matchesState(inst: Agent37Instance, state: SandboxState): boolean {
  return mapAgent37Status(inst.status) === state;
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

interface CodeRule {
  code: SandboxErrorCode;
  retryable?: boolean;
}

const CODE_RULES: Record<string, CodeRule> = {
  agent_error: { code: "Provider" },
  agent_unavailable: { code: "Provider" },
  build_conflict: { code: "Conflict" },
  capacity_unavailable: { code: "QuotaExceeded", retryable: true },
  container_unavailable: { code: "Provider", retryable: false },
  container_unreachable: { code: "Provider", retryable: true },
  domain_exists: { code: "Conflict" },
  file_exists: { code: "Conflict" },
  file_not_found: { code: "NotFound" },
  host_mesh_not_ready: { code: "Provider", retryable: true },
  image_ingest_failed: { code: "Provider", retryable: true },
  image_too_large: { code: "Validation" },
  instance_limit_reached: { code: "QuotaExceeded", retryable: false },
  instance_saturated: { code: "QuotaExceeded", retryable: true },
  instance_suspended: { code: "QuotaExceeded", retryable: false },
  insufficient_balance: { code: "QuotaExceeded", retryable: false },
  internal_error: { code: "Provider", retryable: true },
  invalid_api_key: { code: "Unauthorized" },
  ip_not_allowed: { code: "Unauthorized" },
  memory_not_saved: { code: "Provider", retryable: false },
  modified: { code: "Conflict" },
  no_capacity: { code: "QuotaExceeded", retryable: true },
  not_a_directory: { code: "Validation" },
  not_found: { code: "NotFound" },
  payload_too_large: { code: "Validation" },
  provisioning_failed: { code: "Provider", retryable: true },
  public_port_exists: { code: "Conflict" },
  rate_limited: { code: "QuotaExceeded", retryable: true },
  ssh_key_exists: { code: "Conflict" },
  template_conflict: { code: "Conflict" },
  tier_limit: { code: "QuotaExceeded", retryable: false },
  upstream_timeout: { code: "Timeout" },
  upstream_unreachable: { code: "Provider", retryable: true },
  validation_error: { code: "Validation" },
  wake_failed: { code: "Provider", retryable: true },
  wake_timeout: { code: "Timeout" },
  webhook_limit_reached: { code: "QuotaExceeded", retryable: false },
};

function ruleFor(status: number, code: string | undefined): CodeRule {
  if (code === "invalid_request") {
    return { code: status === 409 ? "Conflict" : "Validation" };
  }
  if (code === "forbidden") {
    return { code: status === 409 ? "Conflict" : "Unauthorized" };
  }
  if (code === "try_again") {
    // 504 on the exec host = the 15-minute wait ran out (command keeps running).
    return status === 504
      ? { code: "Timeout" }
      : { code: "Conflict", retryable: true };
  }
  const rule = code ? CODE_RULES[code] : undefined;
  if (rule) {
    return rule;
  }
  if (status === 401 || status === 403) {
    return { code: "Unauthorized" };
  }
  if (status === 404) {
    return { code: "NotFound" };
  }
  if (status === 402) {
    return { code: "QuotaExceeded", retryable: false };
  }
  if (status === 429) {
    return { code: "QuotaExceeded", retryable: true };
  }
  if (status === 408 || status === 504) {
    return { code: "Timeout" };
  }
  if (status === 409 || status === 412) {
    return { code: "Conflict" };
  }
  if (status === 400 || status === 413 || status === 422) {
    return { code: "Validation" };
  }
  return { code: "Provider", retryable: status >= 500 };
}

function causeCode(err: Error): string | undefined {
  const { cause } = err as { cause?: { code?: unknown } };
  return typeof cause?.code === "string" ? cause.code : undefined;
}

/** Normalize anything thrown by this adapter into a `SandboxError`. */
export function mapAgent37Error(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) {
    return err;
  }
  if (err instanceof Agent37ApiError) {
    const rule = ruleFor(err.status, err.code);
    const detail = err.detail ? `\n${err.detail}` : "";
    return new SandboxError(rule.code, `${err.message}${detail}`, {
      cause: err,
      provider: P,
      status: err.status,
      ...(rule.retryable === undefined ? {} : { retryable: rule.retryable }),
    });
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new SandboxError("Timeout", err.message, {
      aborted: true,
      cause: err,
      provider: P,
    });
  }
  if (err instanceof Error) {
    // undici gives up on a silent response after 300 s (headers timeout).
    if (/TIMEOUT/i.test(causeCode(err) ?? "")) {
      return new SandboxError("Timeout", err.message, {
        cause: err,
        provider: P,
      });
    }
    return new SandboxError("Provider", err.message, {
      cause: err,
      provider: P,
    });
  }
  return undefined;
}

const isCode = (err: unknown, code: SandboxErrorCode): boolean =>
  mapAgent37Error(err)?.code === code;

const validation = (msg: string) =>
  new SandboxError("Validation", msg, { provider: P });

// ---------------------------------------------------------------------------
// spec mapping (pure; exported for tests)
// ---------------------------------------------------------------------------

/**
 * Smallest documented shape with at least the requested vCPUs and memory.
 * Agent37 only accepts its fixed shapes, so a free-form request is rounded up.
 */
export function pickShape(
  r: ResolvedSandboxSpec["resources"],
  type: Agent37InstanceType | undefined
): Agent37Resources | undefined {
  if (!r || (r.vcpus === undefined && r.memoryMB === undefined && !r.diskMB)) {
    return undefined;
  }
  const disk = r.diskMB ? Math.max(2, Math.ceil(r.diskMB / 1024)) : undefined;
  const cpu = r.vcpus ?? 0;
  const mem = r.memoryMB === undefined ? 0 : Math.ceil(r.memoryMB / 1024);
  const shapes = type === "vm" || type === "performance" ? VM_SHAPES : SHAPES;
  const shape = shapes.find(([c, m]) => c >= cpu && m >= mem);
  if (!shape) {
    throw validation(
      `no Agent37 shape fits ${cpu} vCPU / ${mem} GB; shapes are ${shapes
        .map(([c, m]) => `${c}/${m}`)
        .join(
          ", "
        )} (vCPU/GB)${type === "vm" || type === "performance" ? "" : "; 8/64 needs instanceType 'vm' or 'performance'"}`
    );
  }
  return { cpu: shape[0], memory: shape[1], ...(disk ? { disk } : {}) };
}

/** `EgressPolicy` -> Agent37 `network`. */
export function toNetwork(policy: EgressPolicy): Agent37Network {
  if (policy.inject?.length) {
    throw validation(
      "agent37 has no egress credential injection (network.inject)"
    );
  }
  if (
    policy.deny &&
    (policy.deny.domains?.length || policy.deny.cidrs?.length)
  ) {
    throw validation(
      "agent37 network policies are allow lists only (network.deny is not supported)"
    );
  }
  if (policy.mode === "allow-all") {
    return "allow-all";
  }
  if (policy.mode === "block-all") {
    return "deny-all";
  }
  const allow = [...(policy.domains ?? []), ...(policy.cidrs ?? [])];
  return allow.length === 0 ? "deny-all" : { allow };
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.min(Math.max(n, lo), hi);

/** Build the `POST /v1/instances` body from a resolved spec. */
export function toCreateBody(
  spec: ResolvedSandboxSpec,
  opts: Pick<Agent37Options, "template" | "instanceType" | "region">,
  idempotencyKey?: string
): Agent37CreateInstance {
  if (spec.resources?.gpu || spec.resources?.gpuCount) {
    throw validation("agent37 instances have no GPUs");
  }
  if (spec.volumes?.length) {
    throw validation(
      "agent37 has no volume API: an instance's own disk persists; mount S3 from inside it for shared data"
    );
  }
  const lc = spec.lifecycle;
  if (lc?.maxAgeMs !== undefined) {
    throw validation(
      "agent37 has no wall-clock lifetime (lifecycle.maxAgeMs); use lifecycle.idleTimeoutMs with onIdle 'pause' or 'destroy', or destroy() it yourself"
    );
  }
  const env: Record<string, string> = { ...spec.env };
  for (const s of spec.secrets ?? []) {
    if (s.mode === "egress") {
      throw validation(
        "agent37 has no egress credential injection (secret mode 'egress')"
      );
    }
    if (s.value === undefined) {
      throw validation(
        `agent37 has no secret store; pass secret '${s.name}' with an inline value`
      );
    }
    env[s.envVar ?? s.name] = s.value;
  }
  const type = opts.instanceType;
  const body: Agent37CreateInstance = {};
  const template = spec.fromSnapshot ?? spec.template ?? opts.template;
  if (template) {
    body.template = template;
  }
  if (type) {
    body.type = type;
  }
  const region = spec.region ?? opts.region;
  if (region) {
    body.region = region;
  }
  if (spec.name) {
    body.name = spec.name.slice(0, 60);
  }
  const metadata = {
    ...spec.metadata,
    ...(idempotencyKey ? { [IDEM_KEY]: idempotencyKey } : {}),
  };
  if (Object.keys(metadata).length > 0) {
    body.metadata = metadata;
  }
  if (Object.keys(env).length > 0) {
    body.env = env;
  }
  const shape = pickShape(spec.resources, type);
  if (shape) {
    body.resources = shape;
  }
  if (lc?.idleTimeoutMs !== undefined || lc?.onIdle) {
    // Agent37 never stops on its own: idle always means sleep (disk-only
    // billing, wakes on the next request). "destroy" adds auto-delete after
    // the shortest allowed stretch asleep (1 h).
    body.auto_sleep = true;
    if (lc.idleTimeoutMs !== undefined) {
      body.idle_timeout_seconds = clamp(
        Math.ceil(lc.idleTimeoutMs / 1000),
        300,
        86_400
      );
    }
    if (lc.onIdle === "destroy") {
      body.auto_delete_seconds = 3600;
    }
  }
  if (spec.network) {
    body.network = toNetwork(spec.network);
  }
  if (spec.previewVisibility === "public" && spec.ports?.length) {
    // Every port already has an authenticated preview URL; only public ports
    // need declaring.
    body.public_ports = spec.ports.map((port) => ({ port }));
  }
  return body;
}

/** Strip the adapter's internal metadata keys. */
function userMetadata(
  meta: Record<string, string> | null | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (k !== IDEM_KEY) {
      out[k] = String(v);
    }
  }
  return out;
}

function toInfo(inst: Agent37Instance): SandboxInfo {
  const metadata = userMetadata(inst.metadata);
  return {
    createdAt: inst.created ? new Date(inst.created * 1000) : undefined,
    id: inst.id,
    metadata,
    name: metadata[SBOX_NAME_KEY] ?? inst.name ?? undefined,
    provider: P,
    raw: inst,
    state: mapAgent37Status(inst.status),
  };
}

/** Lowercase, hyphenated, letter-first, 2–63 chars, never `agent37-…`. */
export function toTemplateName(name: string): string {
  let out = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  if (!/^[a-z]/.test(out)) {
    out = `t-${out}`;
  }
  if (out.startsWith("agent37-")) {
    out = `sbox-${out}`;
  }
  out = out.slice(0, 63).replace(/-+$/, "");
  return out.length < 2 ? `${out}-t` : out;
}

/** `debian:12` -> `docker.io/library/debian:12` (Agent37 wants a full ref). */
export function qualifyImage(image: string): string {
  const first = image.split("/")[0] ?? "";
  if (!image.includes("/")) {
    return `docker.io/library/${image}`;
  }
  if (!first.includes(".") && !first.includes(":") && first !== "localhost") {
    return `docker.io/${image}`;
  }
  return image;
}

const KEEP_ALIVE = ["/bin/sh", "-c", "while :; do sleep 3600; done"];

function lastPoint(series: [number, number][] | undefined) {
  return series && series.length > 0 ? series.at(-1) : undefined;
}

function toMetrics(m: Agent37Metrics): SandboxMetrics {
  const cpu = lastPoint(m.series?.cpu_cores);
  const memPt = lastPoint(m.series?.memory_bytes);
  const disk = lastPoint(m.series?.disk_bytes);
  const mb = (b: number) => Math.round(b / (1024 * 1024));
  const ts = cpu?.[0] ?? memPt?.[0] ?? disk?.[0] ?? m.fetched_at;
  return {
    ...(cpu && m.limits?.cpu_cores
      ? { cpuPercent: (cpu[1] / m.limits.cpu_cores) * 100 }
      : {}),
    ...(memPt ? { memoryUsedMB: mb(memPt[1]) } : {}),
    ...(m.limits?.memory_bytes
      ? { memoryTotalMB: mb(m.limits.memory_bytes) }
      : {}),
    ...(disk ? { diskUsedMB: mb(disk[1]) } : {}),
    ...(m.limits?.disk_bytes ? { diskTotalMB: mb(m.limits.disk_bytes) } : {}),
    raw: m,
    timestamp: new Date((ts ?? Math.floor(Date.now() / 1000)) * 1000),
  };
}

function dirname(path: string): string {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

const SIGNALS: Record<string, number> = {
  HUP: 1,
  INT: 2,
  KILL: 9,
  QUIT: 3,
  TERM: 15,
  USR1: 10,
  USR2: 12,
};

function normalizeSignal(signal: string | undefined): {
  name: string;
  num: number;
} {
  const name = (signal ?? "KILL").toUpperCase().replace(/^SIG/, "");
  const num = /^\d+$/.test(name) ? Number(name) : SIGNALS[name];
  if (num === undefined) {
    throw validation(`unknown signal '${signal}'`);
  }
  return { name, num };
}

/** SIGKILL every process whose argv carries `marker`, children first. */
export function killByMarkerScript(marker: string): string {
  const [head, rest] = [marker.slice(0, 5), marker.slice(5)];
  // The marker is assembled at runtime so this script never matches itself.
  return [
    `m=${head}; m="\${m}${rest}"`,
    "k(){ for c in $(cat /proc/$1/task/*/children 2>/dev/null); do k $c; done; kill -9 $1 2>/dev/null; }",
    `for f in /proc/[0-9]*/cmdline; do c=$(tr '\\0' ' ' < "$f" 2>/dev/null); case "$c" in *"$m"*) p=\${f#/proc/}; k "\${p%/cmdline}";; esac; done`,
    "true",
  ].join("; ");
}

/** Signal (by number) a pid's process tree and its process group. */
export function killPidScript(pid: number, signal: number): string {
  return [
    `k(){ for c in $(cat /proc/$1/task/*/children 2>/dev/null); do k $c; done; kill -${signal} $1 2>/dev/null; }`,
    `k ${pid}`,
    `kill -${signal} -- -${pid} 2>/dev/null`,
    "true",
  ].join("; ");
}

const newToken = () =>
  globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 12);

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("aborted", "AbortError"));
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new DOMException("aborted", "AbortError"));
      },
      { once: true }
    );
  });

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function envVar(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

const factory = defineProvider<Agent37Caps, Agent37Instance, Agent37Options>(
  (opts) => {
    assertSecureBaseUrl(opts.apiUrl, {
      allow: opts.allowInsecureBaseUrl,
      option: "apiUrl",
      provider: P,
    });
    assertSecureBaseUrl(opts.sandboxUrl, {
      allow: opts.allowInsecureBaseUrl,
      option: "sandboxUrl",
      provider: P,
    });
    const previewDomain = (opts.previewDomain ?? DEFAULT_PREVIEW_DOMAIN)
      .replace(/^https?:\/\//, "")
      .replace(/\/+$/, "");
    const pollMs = opts.pollIntervalMs ?? 1000;
    const waitMs = opts.waitTimeoutMs ?? 15 * 60_000;

    const client = (ctx: CallContext, signal?: AbortSignal): Agent37Client => {
      const apiKey = opts.apiKey ?? envVar(ENV_KEY);
      if (!apiKey) {
        throw new SandboxError(
          "Unauthorized",
          `agent37 needs an API key: pass { apiKey } or set ${ENV_KEY}`,
          { provider: P, retryable: false }
        );
      }
      return new Agent37Client({
        apiKey,
        apiUrl: opts.apiUrl,
        fetch: opts.fetch ?? ctx.fetch,
        sandboxUrl: opts.sandboxUrl,
        signal: signal ?? ctx.signal,
      });
    };

    /** Poll `GET` until the instance is `running` (forks, moved starts). */
    async function waitRunning(
      ctx: CallContext,
      id: string
    ): Promise<Agent37Instance> {
      const deadline = Date.now() + waitMs;
      for (;;) {
        const inst = await client(ctx).getInstance(id);
        if (inst.status === "running") {
          return inst;
        }
        if (inst.status === "failed" || inst.status === "deleted") {
          throw new SandboxError(
            "Provider",
            `instance ${id} is ${inst.status}${inst.status_reason ? `: ${inst.status_reason.message}` : ""}`,
            { provider: P, retryable: false }
          );
        }
        if (Date.now() > deadline) {
          throw new SandboxError(
            "Timeout",
            `instance ${id} did not reach 'running' (still '${inst.status}')`,
            { provider: P }
          );
        }
        await sleep(pollMs, ctx.signal);
      }
    }

    /** Best-effort delete that outlives an aborted caller signal. */
    const discard = (ctx: CallContext, id: string) =>
      client(ctx, AbortSignal.timeout(30_000))
        .deleteInstance(id)
        .catch(() => undefined);

    /**
     * Wait for an instance this call made to reach `running`. If it never
     * does (failed, timed out, aborted), delete it: the caller never sees its
     * id, so it would otherwise keep billing as an orphan.
     */
    async function adopt(
      ctx: CallContext,
      inst: Agent37Instance
    ): Promise<Agent37Instance> {
      if (inst.status === "running") {
        return inst;
      }
      try {
        return await waitRunning(ctx, inst.id);
      } catch (error) {
        await discard(ctx, inst.id);
        throw error;
      }
    }

    const execUser = (user: string | undefined): { user?: "root" } => {
      if (user === undefined || user === "") {
        return {};
      }
      if (user === "root") {
        return { user: "root" };
      }
      throw validation(
        `agent37 exec runs as the image's default user or 'root' (got '${user}')`
      );
    };

    /** One buffered exec as the default user; throws on platform errors. */
    const run = (
      ctx: CallContext,
      id: string,
      command: string,
      extra: { user?: "root"; signal?: AbortSignal } = {}
    ): Promise<Agent37ExecResult> =>
      client(ctx).exec(
        id,
        { command, ...(extra.user ? { user: "root" } : {}) },
        extra.signal
      );

    const previewUrl = (id: string, port: number) =>
      `https://${id}-${port}.${previewDomain}`;

    const makeHandle = (
      instance: Agent37Instance
    ): DriverHandle<Agent37Instance> => {
      const { id } = instance;
      /** Locally tracked background processes: pid -> finisher. */
      const procs = new Map<
        number,
        (exitCode: number, signal?: string) => void
      >();

      async function readFile(
        ctx: CallContext,
        path: string
      ): Promise<Uint8Array> {
        const p = sq(path);
        const first = await run(
          ctx,
          id,
          `p=${p}; if [ -d "$p" ]; then echo "$p: Is a directory" >&2; exit ${IS_DIR_EXIT}; fi; if [ ! -e "$p" ]; then echo "$p: No such file or directory" >&2; exit ${NOT_FOUND_EXIT}; fi; wc -c < "$p"; dd if="$p" bs=${READ_CHUNK} count=1 2>/dev/null | base64`
        );
        if (first.exit_code !== 0) {
          const msg = `cannot read '${path}': ${first.stderr.trim() || `exit ${first.exit_code}`}`;
          throw new SandboxError(
            first.exit_code === NOT_FOUND_EXIT
              ? "NotFound"
              : first.exit_code === IS_DIR_EXIT
                ? "Validation"
                : "Provider",
            msg,
            { provider: P, retryable: false }
          );
        }
        const nl = first.stdout.indexOf("\n");
        const size = Number(first.stdout.slice(0, nl).trim());
        if (!Number.isFinite(size) || first.truncated) {
          throw new SandboxError("Provider", `cannot read '${path}'`, {
            provider: P,
          });
        }
        const out = new Uint8Array(size);
        const head = base64ToBytes(first.stdout.slice(nl + 1));
        out.set(head.subarray(0, size), 0);
        for (let i = 1; i * READ_CHUNK < size; i++) {
          const r = await run(
            ctx,
            id,
            `dd if=${p} bs=${READ_CHUNK} skip=${i} count=1 2>/dev/null | base64`
          );
          if (r.exit_code !== 0 || r.truncated) {
            throw new SandboxError(
              "Provider",
              `cannot read '${path}' at offset ${i * READ_CHUNK}: ${r.stderr.trim()}`,
              { provider: P }
            );
          }
          const chunk = base64ToBytes(r.stdout);
          out.set(chunk.subarray(0, size - i * READ_CHUNK), i * READ_CHUNK);
        }
        return out;
      }

      async function writeFile(
        ctx: CallContext,
        path: string,
        data: Uint8Array
      ): Promise<void> {
        const p = sq(path);
        let offset = 0;
        do {
          const b64 = bytesToBase64(
            data.subarray(offset, offset + WRITE_CHUNK)
          );
          const script =
            offset === 0
              ? `mkdir -p ${sq(dirname(path))} && printf '%s' '${b64}' | base64 -d > ${p}`
              : `printf '%s' '${b64}' | base64 -d >> ${p}`;
          const r = await run(ctx, id, script);
          if (r.exit_code !== 0) {
            throw new SandboxError(
              /denied/i.test(r.stderr) ? "Unauthorized" : "Provider",
              `write failed: '${path}': ${r.stderr.trim()}`,
              { provider: P, retryable: false }
            );
          }
          offset += WRITE_CHUNK;
        } while (offset < data.length);
      }

      const findPublicPort = async (ctx: CallContext, port: number) =>
        (await client(ctx).getInstance(id)).public_ports?.find(
          (pp) => pp.port === port
        );

      return {
        id,
        name: instance.name ?? undefined,
        raw: instance,

        async getInfo(ctx) {
          return toInfo(await client(ctx).getInstance(id));
        },
        async destroy(ctx) {
          try {
            await client(ctx).deleteInstance(id);
          } catch (error) {
            // A repeat delete answers 404: it is already gone.
            if (!isCode(error, "NotFound")) {
              throw error;
            }
          }
        },
        async stop(ctx) {
          await client(ctx).lifecycle(id, "stop");
        },
        async pause(ctx) {
          await client(ctx).lifecycle(id, "sleep");
        },
        async resume(ctx) {
          const { status, body } = await client(ctx).lifecycle(id, "start");
          if (status === 202 || body?.status !== "running") {
            await waitRunning(ctx, id);
          }
        },

        exec(cmd: string, options: ExecOptions, ctx: CallContext): DriverExec {
          const queue = new AsyncQueue<OutputEvent>();
          const marker = `sbox-${newToken()}`;
          const ac = new AbortController();
          ctx.signal?.addEventListener("abort", () => ac.abort(), {
            once: true,
          });
          let done = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const finish = (fn: () => void) => {
            if (done) {
              return;
            }
            done = true;
            if (timer) {
              clearTimeout(timer);
            }
            fn();
          };
          const killRemote = () =>
            run(ctx, id, killByMarkerScript(marker), { user: "root" }).catch(
              () => undefined
            );
          const { timeoutMs } = options;
          if (timeoutMs !== undefined && timeoutMs > 0) {
            timer = setTimeout(() => {
              finish(() =>
                queue.fail(
                  new SandboxError(
                    "Timeout",
                    `command timed out after ${timeoutMs}ms`,
                    { provider: P, timedOut: true }
                  )
                )
              );
              void killRemote().finally(() => ac.abort());
            }, timeoutMs);
          }
          void (async () => {
            const user = execUser(options.user);
            // `$0` = marker, so a kill can find this exact command in /proc.
            return client(ctx).exec(
              id,
              { command: `sh -c ${sq(cmd)} ${marker}`, ...user },
              ac.signal
            );
          })()
            .then((r) =>
              finish(() => {
                if (r.stdout) {
                  queue.push({ data: r.stdout, type: "stdout" });
                }
                if (r.stderr) {
                  queue.push({ data: r.stderr, type: "stderr" });
                }
                queue.push({ exitCode: r.exit_code, type: "exit" });
                queue.close();
              })
            )
            .catch((error: unknown) =>
              finish(() => queue.fail(mapAgent37Error(error) ?? error))
            );
          return {
            async kill() {
              await killRemote();
              finish(() => {
                queue.push({ exitCode: 137, signal: "SIGKILL", type: "exit" });
                queue.close();
              });
              ac.abort();
            },
            pid: Promise.resolve(marker),
            [Symbol.asyncIterator]: () => queue.iterator(),
          };
        },

        async spawn(cmd, options, ctx): Promise<DriverProcess> {
          const user = execUser(options.user);
          const base = `/tmp/.sbox-${newToken()}`;
          const marker = `sbox-${newToken()}`;
          const files = {
            err: `${base}.err`,
            out: `${base}.out`,
            rc: `${base}.rc`,
          };
          const { pid } = await client(ctx).exec(id, {
            background: true,
            command: `sh -c ${sq(cmd)} ${marker} >${files.out} 2>${files.err}; echo $? >${files.rc}`,
            ...user,
          });
          const queue = new AsyncQueue<OutputEvent>();
          let done = false;
          const finish = (fn: () => void) => {
            if (!done) {
              done = true;
              procs.delete(pid);
              fn();
            }
          };
          procs.set(pid, (exitCode, signal) =>
            finish(() => {
              queue.push({
                exitCode,
                type: "exit",
                ...(signal ? { signal } : {}),
              });
              queue.close();
            })
          );
          const deadline =
            options.timeoutMs && options.timeoutMs > 0
              ? Date.now() + options.timeoutMs
              : undefined;
          void (async () => {
            for (;;) {
              await sleep(pollMs);
              if (done) {
                return;
              }
              if (deadline !== undefined && Date.now() > deadline) {
                await run(ctx, id, killPidScript(pid, 9), {
                  user: "root",
                }).catch(() => undefined);
                finish(() =>
                  queue.fail(
                    new SandboxError(
                      "Timeout",
                      `command timed out after ${options.timeoutMs}ms`,
                      { provider: P, timedOut: true }
                    )
                  )
                );
                return;
              }
              const rc = await run(ctx, id, `cat ${files.rc}`);
              if (rc.exit_code !== 0 || rc.stdout.trim() === "") {
                continue;
              }
              const [out, err] = [
                await readFile(ctx, files.out).catch(() => new Uint8Array()),
                await readFile(ctx, files.err).catch(() => new Uint8Array()),
              ];
              await run(
                ctx,
                id,
                `rm -f ${files.out} ${files.err} ${files.rc}`
              ).catch(() => undefined);
              const dec = new TextDecoder();
              finish(() => {
                if (out.length > 0) {
                  queue.push({ data: dec.decode(out), type: "stdout" });
                }
                if (err.length > 0) {
                  queue.push({ data: dec.decode(err), type: "stderr" });
                }
                queue.push({
                  exitCode: Number(rc.stdout.trim()),
                  type: "exit",
                });
                queue.close();
              });
            }
          })().catch((error: unknown) =>
            finish(() => queue.fail(mapAgent37Error(error) ?? error))
          );
          return {
            id: String(pid),
            async kill(signal) {
              const sig = normalizeSignal(signal);
              await run(ctx, id, killPidScript(pid, sig.num), {
                user: "root",
              });
              procs.get(pid)?.(128 + sig.num, `SIG${sig.name}`);
            },
            pid: Promise.resolve(String(pid)),
            [Symbol.asyncIterator]: () => queue.iterator(),
          };
        },

        async killProcess(processId, signal, ctx) {
          if (!/^\d+$/.test(processId)) {
            throw new SandboxError(
              "NotFound",
              `no process '${processId}' (agent37 process ids are pids)`,
              { provider: P }
            );
          }
          const sig = normalizeSignal(signal);
          const pid = Number(processId);
          await run(ctx, id, killPidScript(pid, sig.num), { user: "root" });
          procs.get(pid)?.(128 + sig.num, `SIG${sig.name}`);
        },

        readFile: (path, ctx) => readFile(ctx, path),
        writeFile: (path, data, ctx) => writeFile(ctx, path, data),

        async exposePort(port, o, ctx) {
          if (o.private) {
            const s = await client(ctx).signedUrl(id, {
              port,
              ...(opts.signedUrlTtlSeconds
                ? { ttl_seconds: opts.signedUrlTtlSeconds }
                : {}),
            });
            return {
              auth: { type: "signed-url" },
              expiresAt: new Date(s.expires_at * 1000),
              port,
              url: s.url,
            };
          }
          const existing = await findPublicPort(ctx, port);
          const pp =
            existing ?? (await client(ctx).createPublicPort(id, { port }));
          return { auth: { type: "public" }, port, url: pp.url };
        },
        async unexposePort(port, ctx) {
          try {
            await client(ctx).deletePublicPort(id, port);
          } catch (error) {
            if (!isCode(error, "NotFound")) {
              throw error;
            }
          }
        },
        async listPorts(ctx): Promise<Preview[]> {
          const inst = await client(ctx).getInstance(id);
          return (inst.public_ports ?? []).map((pp) => ({
            auth: { type: "public" },
            port: pp.port,
            url: pp.url,
          }));
        },
        async proxyFetch(port, path, init, ctx) {
          const apiKey = opts.apiKey ?? envVar(ENV_KEY) ?? "";
          const headers = new Headers(init?.headers);
          headers.set("x-agent37-key", apiKey);
          return (opts.fetch ?? ctx.fetch)(
            new URL(path ?? "/", previewUrl(id, port)).toString(),
            { ...init, headers }
          );
        },

        async setEgressPolicy(policy, ctx) {
          await client(ctx).editInstance(id, { network: toNetwork(policy) });
        },

        async getMetrics(ctx) {
          return toMetrics(await client(ctx).getMetrics(id, 1));
        },

        async snapshot(o, ctx): Promise<SnapshotRef> {
          if (o.mode === "memory") {
            throw new SandboxError(
              "NotSupported",
              "agent37 snapshots capture the disk only (mode 'memory')",
              { provider: P, retryable: false }
            );
          }
          const name = toTemplateName(
            o.name ?? `sbox-snap-${id}-${Date.now().toString(36)}`
          );
          const t = await client(ctx).snapshotInstance(id, { name });
          const ref = t.revision ? `${t.name}@${t.revision}` : t.name;
          return {
            createdAt: t.created ? new Date(t.created * 1000) : new Date(),
            id: ref,
            includesMemory: false,
            name: t.name,
            provider: P,
            raw: t,
          };
        },
        async deleteSnapshot(ref, ctx) {
          // A snapshot is a template; deleting it removes every revision.
          await client(ctx).deleteTemplate(ref.replace(/@.*$/, ""));
        },

        async fork(count, ctx) {
          const source = await client(ctx).getInstance(id);
          // A clone is not the named sandbox, nor the original create retry.
          const meta = Object.fromEntries(
            Object.entries(source.metadata ?? {}).filter(
              ([k]) => k !== IDEM_KEY && k !== SBOX_NAME_KEY
            )
          );
          const out: DriverHandle<Agent37Instance>[] = [];
          for (let i = 0; i < count; i++) {
            const { status, body } = await client(ctx).forkInstance(id, {
              metadata: meta,
            });
            const child =
              status === 202 || body.status !== "running"
                ? await adopt(ctx, { ...body, status: "provisioning" })
                : body;
            out.push(makeHandle(child));
          }
          return out;
        },
      };
    };

    // ---- templates ---------------------------------------------------------

    const toRef = (t: Agent37Template, cacheKey?: string): TemplateRef => ({
      cacheKey:
        cacheKey ??
        (t.description?.includes(CACHE_TAG)
          ? t.description
              .slice(t.description.indexOf(CACHE_TAG) + CACHE_TAG.length)
              .split(/\s/)[0]
          : undefined),
      createdAt: t.created ? new Date(t.created * 1000) : undefined,
      id: t.name,
      name: t.name,
      provider: P,
      raw: t,
    });

    /** `FROM`-relative Dockerfile lines for the spec's env/workdir/user/startCmd. */
    const dockerExtras = (spec: TemplateSpec): string[] => {
      const lines: string[] = [];
      for (const [k, v] of Object.entries(spec.env ?? {})) {
        lines.push(`ENV ${k}=${JSON.stringify(v)}`);
      }
      if (spec.workdir) {
        lines.push(`WORKDIR ${spec.workdir}`);
      }
      if (spec.user) {
        lines.push(`USER ${spec.user}`);
      }
      if (spec.startCmd) {
        lines.push(
          `ENTRYPOINT ${JSON.stringify(["/bin/sh", "-c", spec.startCmd])}`
        );
      }
      return lines;
    };

    async function cloudBuild(
      ctx: CallContext,
      name: string,
      description: string,
      dockerfile: string,
      contextFiles: Map<string, Uint8Array>,
      registryAuth:
        | Record<string, { username: string; password: string }>
        | undefined,
      onEvent: Parameters<DriverTemplates["build"]>[1]["onEvent"],
      signal: AbortSignal | undefined
    ): Promise<Agent37Template> {
      const c = client(ctx, signal);
      contextFiles.set("Dockerfile", new TextEncoder().encode(dockerfile));
      const gz = await gzip(tarContext(contextFiles));
      const build = await c.createTemplateBuild({
        description,
        name,
        size_bytes: gz.length,
      });
      if (!build.upload_url) {
        throw new SandboxError("Provider", "agent37 build has no upload_url", {
          provider: P,
        });
      }
      await c.uploadContext(build.upload_url, gz);
      await c.startTemplateBuild(
        build.id,
        registryAuth ? { registry_auth: registryAuth } : undefined
      );
      onEvent({ status: "building", type: "status" });
      let offset = 0;
      for (;;) {
        const b = await c.templateBuildLogs(build.id, offset);
        for (const line of (b.data ?? "").split("\n")) {
          if (line) {
            onEvent({ line, type: "log" });
          }
        }
        offset = b.offset ?? offset;
        if (b.status === "succeeded") {
          return c.getTemplate(b.template?.name ?? name);
        }
        if (b.status === "failed") {
          throw new SandboxError(
            b.error?.code === "invalid_request" ? "Validation" : "Provider",
            `agent37 template build ${build.id} failed: ${b.error?.code ?? "unknown"}: ${b.error?.message ?? ""}`.trim(),
            { provider: P, retryable: b.error?.code === "try_again" }
          );
        }
        await sleep(pollMs, signal);
      }
    }

    const templates: DriverTemplates = {
      async build(spec, { onEvent, signal }, ctx) {
        if (spec.readyCmd) {
          throw validation("agent37 templates have no readyCmd hook");
        }
        const name = toTemplateName(spec.name);
        const description = `${CACHE_TAG}${spec.cacheKey}`;
        const src = spec.source;
        if ("image" in src && src.image !== undefined) {
          const image = qualifyImage(src.image);
          const extras = dockerExtras({ ...spec, startCmd: undefined });
          if (extras.length > 0) {
            // env/workdir/user need a build: FROM the image, then the extras.
            const host = image.split("/")[0]!;
            const t = await cloudBuild(
              ctx,
              name,
              description,
              [
                `FROM ${image}`,
                ...extras,
                ...(spec.startCmd
                  ? [
                      `ENTRYPOINT ${JSON.stringify(["/bin/sh", "-c", spec.startCmd])}`,
                    ]
                  : opts.keepAlive === false
                    ? []
                    : [`ENTRYPOINT ${JSON.stringify(KEEP_ALIVE)}`]),
              ].join("\n"),
              new Map(),
              src.registryAuth ? { [host]: src.registryAuth } : undefined,
              onEvent,
              signal
            );
            return toRef(t, spec.cacheKey);
          }
          const body: Agent37CreateTemplate = {
            description,
            image_ref: image,
            name,
            ...(src.registryAuth ? { registry_auth: src.registryAuth } : {}),
            ...(spec.startCmd
              ? { entrypoint: ["/bin/sh", "-c", spec.startCmd] }
              : opts.keepAlive === false
                ? {}
                : { entrypoint: KEEP_ALIVE }),
          };
          onEvent({
            message: `importing ${image}`,
            status: "building",
            type: "status",
          });
          let t: Agent37Template;
          try {
            t = await client(ctx, signal).createTemplate(body);
          } catch (error) {
            if (!isCode(error, "Conflict")) {
              throw error;
            }
            // Same name, new content (a forced rebuild): publish a new revision.
            const { name: _n, ...patch } = body;
            t = (
              await client(ctx, signal).request<Agent37Template>(
                "api",
                "PATCH",
                `/templates/${encodeURIComponent(name)}`,
                patch
              )
            ).body;
          }
          return toRef(t, spec.cacheKey);
        }
        if ("dockerfile" in src && src.dockerfile !== undefined) {
          const files = await loadTemplateContext(src.context);
          const t = await cloudBuild(
            ctx,
            name,
            description,
            [src.dockerfile.trimEnd(), ...dockerExtras(spec)].join("\n"),
            files,
            undefined,
            onEvent,
            signal
          );
          return toRef(t, spec.cacheKey);
        }
        throw validation(
          "agent37 builds templates from a Dockerfile or an image; snapshot() already returns a bootable template"
        );
      },

      async lookup(idOrKey, ctx) {
        const c = client(ctx);
        const bare = idOrKey.replace(/@.*$/, "");
        if (TEMPLATE_NAME_RE.test(bare) || bare.includes("/")) {
          try {
            const t = await c.getTemplate(idOrKey);
            if (t.status !== "failed") {
              return toRef(t);
            }
          } catch (error) {
            if (!isCode(error, "NotFound") && !isCode(error, "Validation")) {
              throw error;
            }
          }
        }
        for (const t of await c.listTemplates()) {
          if (
            t.scope === "workspace" &&
            t.status !== "failed" &&
            t.description?.includes(`${CACHE_TAG}${idOrKey}`)
          ) {
            return toRef(t, idOrKey);
          }
        }
        return undefined;
      },

      async *list(ctx) {
        for (const t of await client(ctx).listTemplates()) {
          if (t.scope === "workspace") {
            yield toRef(t);
          }
        }
      },

      async delete(ref, ctx) {
        await client(ctx).deleteTemplate(ref.replace(/@.*$/, ""));
      },
    };

    // ---- provider ----------------------------------------------------------

    async function* filtered(
      ctx: CallContext,
      filter: ListFilter | undefined
    ): AsyncGenerator<SandboxInfo> {
      let n = 0;
      // `GET /v1/instances` returns every instance at once: filter here.
      for (const inst of await client(ctx).listInstances()) {
        const state = mapAgent37Status(inst.status);
        if (state === "destroyed" && filter?.state !== "destroyed") {
          continue;
        }
        if (filter?.state && !matchesState(inst, filter.state)) {
          continue;
        }
        const info = toInfo(inst);
        if (
          filter?.metadata &&
          !Object.entries(filter.metadata).every(
            ([k, v]) => info.metadata[k] === v
          )
        ) {
          continue;
        }
        if (filter?.limit !== undefined && n >= filter.limit) {
          return;
        }
        n++;
        yield info;
      }
    }

    const provider: SandboxProvider<Agent37Caps, Agent37Instance> = {
      capabilities: AGENT37_CAPS,
      flags: AGENT37_FLAGS,
      mapError: mapAgent37Error,
      name: P,
      templates,

      async create(spec, ctx) {
        // No native idempotency key: a retried create finds the instance its
        // first attempt made through the key stored in metadata.
        const body = toCreateBody(spec, opts, ctx.idempotencyKey);
        if (ctx.idempotencyKey) {
          for (const inst of await client(ctx).listInstances()) {
            if (inst.metadata?.[IDEM_KEY] !== ctx.idempotencyKey) {
              continue;
            }
            const state = mapAgent37Status(inst.status);
            if (state === "error") {
              // An earlier attempt's instance that failed to provision.
              await discard(ctx, inst.id);
            } else if (state !== "destroyed") {
              return makeHandle(await adopt(ctx, inst));
            }
          }
        }
        return makeHandle(
          await adopt(ctx, await client(ctx).createInstance(body))
        );
      },

      async connect(id, ctx) {
        return makeHandle(await client(ctx).getInstance(id));
      },

      list: (filter, ctx) => filtered(ctx, filter),

      async verify(ctx) {
        // The wallet read is the cheapest authenticated call; never creates.
        await client(ctx).getBilling();
        return {};
      },
    };
    return provider;
  }
);

/**
 * Agent37 Cloud provider. The key defaults to `AGENT37_API_KEY`.
 *
 * ```ts
 * import { createSandboxClient } from "sbox-sdk";
 * import { agent37 } from "sbox-sdk/agent37";
 *
 * const client = createSandboxClient({ provider: agent37() });
 * ```
 */
export function agent37(
  opts: Agent37Options = {}
): SandboxProvider<Agent37Caps, Agent37Instance> {
  return factory(opts);
}
