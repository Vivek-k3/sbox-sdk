/**
 * `sbox-sdk/upstash-box` — adapter for Upstash Box (`@upstash/box`).
 *
 * A box is a persistent Linux container (Debian, `/workspace/home`) that
 * pauses itself when idle: disk survives, processes do not, and the next
 * request wakes it. Commands run over Box "live sessions" (a WebSocket per
 * process), which give native cwd/env, streamed stdout/stderr, stdin, signals
 * and real exit codes. Files move base64-encoded through the file API, so
 * binary content round-trips.
 *
 * Snapshots capture the filesystem and seed NEW boxes (`fromSnapshot`); they
 * cannot be restored in place. `fork` is emulated as snapshot + N boots.
 *
 * Requires the optional peer dependency `@upstash/box` (Node only: live
 * sessions set an auth header on the WebSocket handshake).
 */
import type {
  BoxConfig,
  BoxConnectionOptions,
  BoxData,
  BoxSize,
  Box,
  EphemeralBox,
  EphemeralBoxConfig,
  EphemeralBoxData,
  ExecSessionHandle,
  NetworkPolicy,
  Runtime,
  Snapshot,
} from "@upstash/box";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  base64ToBytes,
  bytesToBase64,
  envValue,
  SandboxError,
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
  FileBody,
  FileInfo,
  ListFilter,
  OutputEvent,
  Preview,
  ProcessInfo,
  PtyOptions,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotOptions,
  SnapshotRef,
  SshCredentials,
} from "../adapter/index.js";

export interface UpstashBoxOptions {
  /** Use TTL-bound EphemeralBox instances with reduced capabilities. */
  ephemeral?: boolean;
  /** Box API key (`UPSTASH_BOX_API_KEY`). */
  apiKey: string;
  /** API base URL. Defaults to `https://us-east-1.box.upstash.com`. */
  baseUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  /** Default runtime image for new boxes. `spec.template` overrides it. */
  runtime?: Runtime;
  /** Default size when `spec.resources` is not given. Box default: `small`. */
  size?: BoxSize;
  /** Keep new boxes running instead of pausing them when idle (billed flat). */
  keepAlive?: boolean;
  /** Request timeout for API calls, in ms. SDK default: 600000. */
  timeoutMs?: number;
  /** Send the SDK's anonymous telemetry headers. SDK default: true. */
  enableTelemetry?: boolean;
  /**
   * Experimental, off by default. Enables `sandbox.ssh.create()`. Box SSH
   * logs in with the account API key, so the returned credentials contain
   * `apiKey` as the password: anyone who sees them can use your whole Box
   * account. Only enable this when the caller is the key's owner.
   */
  experimentalSsh?: boolean;
}

export const UPSTASH_BOX_CAPS = {
  background: "native",
  codeInterpreter: "native",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "emulated",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "unsupported",
  pause: "native",
  privatePreview: "native",
  proxiedFetch: "unsupported",
  pty: "native",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native",
  // Opt-in: see `UpstashBoxOptions.experimentalSsh`.
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "unsupported",
  streaming: "native",
  templateBuild: "unsupported",
  volumes: "unsupported",
} as const satisfies CapabilityMap;

export type UpstashBoxCaps = typeof UPSTASH_BOX_CAPS;

/** Capabilities with `experimentalSsh: true`. */
export const UPSTASH_BOX_SSH_CAPS = {
  ...UPSTASH_BOX_CAPS,
  ssh: "native",
} as const satisfies CapabilityMap;

export type UpstashBoxSshCaps = typeof UPSTASH_BOX_SSH_CAPS;

/** Ephemeral boxes have no previews, manual pause, PTY, SSH or policy updates. */
export const UPSTASH_EPHEMERAL_BOX_CAPS = {
  ...UPSTASH_BOX_CAPS,
  egressControl: "unsupported",
  exposePort: "unsupported",
  fork: "unsupported",
  pause: "unsupported",
  privatePreview: "unsupported",
  pty: "unsupported",
} as const satisfies CapabilityMap;

export type UpstashEphemeralBoxCaps = typeof UPSTASH_EPHEMERAL_BOX_CAPS;
export type UpstashEphemeralBoxRaw = EphemeralBox;
type AnyCaps = UpstashBoxCaps | UpstashBoxSshCaps | UpstashEphemeralBoxCaps;
type AnyBox = Box | EphemeralBox;

const UPSTASH_BOX_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: true,
  // A paused box keeps its disk; running processes are stopped.
  preservesMemoryOnPause: false,
  previewBrowserAuth: false,
  previewModel: "subdomain",
  resumeChangesId: false,
  templateSources: [],
  idempotency: "exact", // unique box name derived from the key
  limits: {
    maxLabels: 5,
  },
  // Box's native sizes; there is no xlarge.
  sizes: {
    large: { diskMB: 30 * 1024, memoryMB: 16 * 1024, vcpus: 8 },
    medium: { diskMB: 20 * 1024, memoryMB: 8 * 1024, vcpus: 4 },
    small: { diskMB: 10 * 1024, memoryMB: 4 * 1024, vcpus: 2 },
  },
  specSupport: {
    diskMB: "approximate",
    gpu: "rejected",
    idleTimeoutMs: "rejected",
    maxAgeMs: "rejected",
    memoryMB: "approximate",
    shmMB: "ignored",
    vcpus: "approximate",
  },
};

/**
 * Ephemeral boxes: `lifecycle.maxAgeMs` is the box's TTL. It travels in whole
 * seconds (so it is rounded up to 1000 ms steps, with a 1 s floor) and Box
 * caps it at three days. `create()` still passes the unique name derived from
 * the idempotency key to `EphemeralBox.create`, so "exact" holds here too.
 */
const UPSTASH_EPHEMERAL_BOX_FLAGS: CapabilityFlags = {
  ...UPSTASH_BOX_FLAGS,
  limits: {
    ...UPSTASH_BOX_FLAGS.limits,
    maxAgeStepMs: 1000,
    minMaxAgeMs: 1000,
  },
  preservesDiskOnStop: false,
  previewModel: "none",
  specSupport: {
    ...UPSTASH_BOX_FLAGS.specSupport,
    maxAgeMs: "approximate",
    // Unlike ordinary boxes, toEphemeralBoxConfig throws on shmMB.
    shmMB: "rejected",
  },
};

export type UpstashBoxRaw = Box;

const PROVIDER = "upstash-box";
const DEFAULT_BASE_URL = "https://us-east-1.box.upstash.com";
const REGION = "us-east-1";
/** Ms to wait for a killed session to report its exit before hanging up. */
const KILL_GRACE_MS = 5000;

const RUNTIMES: readonly Runtime[] = [
  "node",
  "python",
  "golang",
  "ruby",
  "rust",
  "node-alpine",
  "python-alpine",
  "golang-alpine",
  "ruby-alpine",
  "rust-alpine",
];

/** Box sizes, smallest first (see the Box keep-alive docs). */
const SIZES: readonly {
  size: BoxSize;
  vcpus: number;
  memoryMB: number;
  diskMB: number;
}[] = [
  { diskMB: 10 * 1024, memoryMB: 4 * 1024, size: "small", vcpus: 2 },
  { diskMB: 20 * 1024, memoryMB: 8 * 1024, size: "medium", vcpus: 4 },
  { diskMB: 30 * 1024, memoryMB: 16 * 1024, size: "large", vcpus: 8 },
];

/** Box label rules: `[A-Za-z0-9._:-]`, at most 20 characters, 5 labels. */
const LABEL_RE = /^[\w.:-]{1,20}$/;
const MAX_LABELS = 5;

// --------------------------------------------------------------------------
// lazy module loader
// --------------------------------------------------------------------------

type Mod = typeof import("@upstash/box");
let cachedMod: Promise<Mod> | undefined;
function loadBox(): Promise<Mod> {
  cachedMod ??= import("@upstash/box");
  return cachedMod;
}

// --------------------------------------------------------------------------
// errors
// --------------------------------------------------------------------------

function statusOf(err: Error): number | undefined {
  const s = (err as { statusCode?: unknown }).statusCode;
  return typeof s === "number" ? s : undefined;
}

/** Normalize `@upstash/box` errors (`BoxError` with an optional HTTP status). */
export function mapUpstashBoxError(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) {
    return err;
  }
  if (!(err instanceof Error)) {
    return undefined;
  }
  const opts = { cause: err, provider: PROVIDER };
  if (err.name === "AbortError" || err.name === "TimeoutError") {
    return new SandboxError("Timeout", err.message, opts);
  }
  const status = statusOf(err);
  if (status === undefined) {
    if (err.name !== "BoxError") {
      return undefined;
    }
    if (/timed? ?out/i.test(err.message)) {
      return new SandboxError("Timeout", err.message, opts);
    }
    if (/no such file|not found|does not exist/i.test(err.message)) {
      return new SandboxError("NotFound", err.message, opts);
    }
    if (/apiKey is required/i.test(err.message)) {
      return new SandboxError("Unauthorized", err.message, opts);
    }
    return new SandboxError("Provider", err.message, opts);
  }
  const withStatus = { ...opts, status };
  if (status === 401 || status === 403) {
    return new SandboxError("Unauthorized", err.message, withStatus);
  }
  if (status === 404) {
    return new SandboxError("NotFound", err.message, withStatus);
  }
  if (status === 409 || /already (?:in use|exists)/i.test(err.message)) {
    return new SandboxError("Conflict", err.message, withStatus);
  }
  if (status === 402 || status === 429) {
    return new SandboxError("QuotaExceeded", err.message, {
      ...withStatus,
      retryable: status === 429,
    });
  }
  if (status === 408 || status === 504) {
    return new SandboxError("Timeout", err.message, withStatus);
  }
  if (status === 400 || status === 422) {
    // The file API answers a missing path with 400 + "no such file".
    if (/no such file|not found|does not exist/i.test(err.message)) {
      return new SandboxError("NotFound", err.message, withStatus);
    }
    return new SandboxError("Validation", err.message, withStatus);
  }
  return new SandboxError("Provider", err.message, {
    ...withStatus,
    retryable: status >= 500,
  });
}

function wrap(err: unknown): SandboxError {
  return mapUpstashBoxError(err) ?? SandboxError.wrap(err, PROVIDER);
}

function validation(message: string): SandboxError {
  return new SandboxError("Validation", message, { provider: PROVIDER });
}

// --------------------------------------------------------------------------
// pure mappers (exported for tests)
// --------------------------------------------------------------------------

/** Box status → SandboxState. */
export function mapBoxStatus(status: string | undefined): SandboxState {
  switch (status) {
    case "creating": {
      return "creating";
    }
    case "idle":
    case "running": {
      return "running";
    }
    case "paused": {
      return "paused";
    }
    case "error": {
      return "error";
    }
    case "deleted": {
      return "destroyed";
    }
    default: {
      return "unknown";
    }
  }
}

/** Prefix of a label that stores a metadata entry as a hash. */
const HASHED_PREFIX = "h:";
const HASHED_RE = /^h:[\da-f]{16}$/;

/** 64-bit FNV-1a, hex. Stable across runtimes; no crypto needed. */
function fnv1a64(text: string): string {
  let h = 0xcb_f2_9c_e4_84_22_23_25n;
  for (const b of new TextEncoder().encode(text)) {
    // oxlint-disable-next-line no-bitwise -- FNV-1a is defined with XOR
    h ^= BigInt(b);
    // oxlint-disable-next-line no-bitwise -- truncate to 64 bits
    h = (h * 0x1_00_00_00_01_b3n) & 0xff_ff_ff_ff_ff_ff_ff_ffn;
  }
  return h.toString(16).padStart(16, "0");
}

/**
 * One metadata entry → one Box label. Entries that fit Box label rules are
 * stored verbatim (`key:value`, or `key` for an empty value). Anything longer
 * or with other characters is stored as `h:<hash>`: it still filters exactly,
 * but its value can't be read back from the label.
 */
export function labelFor(key: string, value: string): string {
  const verbatim = value === "" ? key : `${key}:${value}`;
  if (key !== "h" && !key.includes(":") && LABEL_RE.test(verbatim)) {
    return verbatim;
  }
  return `${HASHED_PREFIX}${fnv1a64(JSON.stringify([key, value]))}`;
}

/** Metadata → Box labels. Throws past Box's five-label limit. */
export function encodeLabels(metadata: Record<string, string>): string[] {
  const entries = Object.entries(metadata);
  if (entries.length > MAX_LABELS) {
    throw validation(
      `Upstash Box allows at most ${MAX_LABELS} labels; metadata has ${entries.length} entries`
    );
  }
  return entries.map(([k, v]) => labelFor(k, v));
}

/**
 * Box labels → metadata. Verbatim labels decode directly; a hashed label
 * decodes only when `known` holds the entry it was made from.
 */
export function decodeLabels(
  labels: readonly string[] | undefined,
  known?: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  // defineProperty, so keys like `__proto__` become own entries.
  const put = (k: string, v: string): void => {
    Object.defineProperty(out, k, {
      configurable: true,
      enumerable: true,
      value: v,
      writable: true,
    });
  };
  const set = new Set(labels ?? []);
  for (const label of set) {
    if (HASHED_RE.test(label)) {
      continue;
    }
    const i = label.indexOf(":");
    if (i === -1) {
      put(label, "");
    } else {
      put(label.slice(0, i), label.slice(i + 1));
    }
  }
  for (const [k, v] of Object.entries(known ?? {})) {
    if (set.has(labelFor(k, v))) {
      put(k, v);
    }
  }
  return out;
}

/** True when every entry of `filter` is among the box's labels. */
export function matchesMetadata(
  labels: readonly string[] | undefined,
  filter: Record<string, string>
): boolean {
  const set = new Set(labels ?? []);
  return Object.entries(filter).every(([k, v]) => set.has(labelFor(k, v)));
}

/** Smallest Box size that satisfies the requested resources. */
export function pickSize(
  r: ResolvedSandboxSpec["resources"]
): BoxSize | undefined {
  if (!r) {
    return undefined;
  }
  if (r.gpu || r.gpuCount) {
    throw validation("Upstash Box has no GPUs");
  }
  if (
    r.vcpus === undefined &&
    r.memoryMB === undefined &&
    r.diskMB === undefined
  ) {
    return undefined;
  }
  const fit = SIZES.find(
    (s) =>
      (r.vcpus ?? 0) <= s.vcpus &&
      (r.memoryMB ?? 0) <= s.memoryMB &&
      (r.diskMB ?? 0) <= s.diskMB
  );
  if (!fit) {
    throw validation(
      "requested resources exceed the largest Upstash Box size (8 vCPU, 16 GB RAM, 30 GB disk)"
    );
  }
  return fit.size;
}

/** EgressPolicy → Box network policy. */
export function toNetworkPolicy(policy: EgressPolicy): NetworkPolicy {
  switch (policy.mode) {
    case "allow-all": {
      if (policy.deny?.domains?.length || policy.deny?.cidrs?.length) {
        throw validation(
          "Upstash Box cannot deny destinations under allow-all; use an allow-list"
        );
      }
      return { mode: "allow-all" };
    }
    case "block-all": {
      return { mode: "deny-all" };
    }
    case "allow-list": {
      if (policy.deny?.domains?.length) {
        throw validation(
          "Upstash Box can deny CIDRs only; remove deny.domains from the allow-list"
        );
      }
      return {
        mode: "custom",
        ...(policy.domains?.length ? { allowedDomains: policy.domains } : {}),
        ...(policy.cidrs?.length ? { allowedCidrs: policy.cidrs } : {}),
        ...(policy.deny?.cidrs?.length
          ? { deniedCidrs: policy.deny.cidrs }
          : {}),
      };
    }
    default: {
      throw validation(`unknown egress mode ${String(policy.mode)}`);
    }
  }
}

/** `EgressPolicy.inject` → Box `attachHeaders` (host pattern → headers). */
export function toAttachHeaders(
  policy: EgressPolicy | undefined
): Record<string, Record<string, string>> | undefined {
  if (!policy?.inject?.length) {
    return undefined;
  }
  const out: Record<string, Record<string, string>> = {};
  for (const inj of policy.inject) {
    const headers: Record<string, string> = {};
    for (const [header, src] of Object.entries(inj.headers)) {
      if (typeof src === "string") {
        headers[header] = src;
      } else if (src.value === undefined) {
        throw validation(
          `Upstash Box has no secret store; pass secret '${src.name}' with an inline value`
        );
      } else {
        headers[header] = src.value;
      }
    }
    for (const domain of inj.domains) {
      out[domain] = { ...out[domain], ...headers };
    }
  }
  return out;
}

/** ResolvedSandboxSpec → `Box.create` config (without connection options). */
export function toBoxConfig(
  spec: ResolvedSandboxSpec,
  opts: Pick<UpstashBoxOptions, "runtime" | "size" | "keepAlive">
): BoxConfig {
  if (spec.templateRef) {
    throw validation(
      "Upstash Box has no custom images; boot from a snapshot instead"
    );
  }
  if (spec.volumes && spec.volumes.length > 0) {
    throw validation("Upstash Box has no attachable volumes");
  }
  if (spec.region && spec.region !== REGION) {
    throw validation(
      `Upstash Box runs in ${REGION} only (got ${JSON.stringify(spec.region)})`
    );
  }
  const maxAge = spec.lifecycle?.maxAgeMs ?? spec.ttlMs;
  if (maxAge !== undefined) {
    throw validation(
      "Upstash Box has no max-age; boxes pause when idle and persist until destroyed"
    );
  }
  const onIdle = spec.lifecycle?.onIdle ?? spec.onIdle;
  if (onIdle === "destroy") {
    throw validation(
      "Upstash Box pauses idle boxes; it cannot destroy them on idle"
    );
  }
  if (spec.lifecycle?.idleTimeoutMs !== undefined) {
    throw validation(
      "Upstash Box sets its own idle timeout; lifecycle.idleTimeoutMs cannot be applied"
    );
  }
  if (spec.lifecycle?.autoResume === false) {
    throw validation(
      "Upstash Box always wakes a paused box on the next request; autoResume: false cannot be applied"
    );
  }
  // "pause" and "stop" both match Box's idle pause (disk kept, processes
  // stopped), unless keep-alive turns idle pausing off.
  if (opts.keepAlive && onIdle !== undefined) {
    throw validation(
      `keep-alive boxes never pause when idle; remove lifecycle.onIdle ("${onIdle}") or keepAlive`
    );
  }
  let runtime = opts.runtime;
  if (spec.template !== undefined) {
    if (!RUNTIMES.includes(spec.template as Runtime)) {
      throw validation(
        `unknown Upstash Box runtime ${JSON.stringify(spec.template)}; expected one of ${RUNTIMES.join(", ")}`
      );
    }
    runtime = spec.template as Runtime;
  }
  const env: Record<string, string> = { ...spec.env };
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress") {
      // Delivered through `network.inject` -> attachHeaders, never as env.
      continue;
    }
    if (secret.value === undefined) {
      throw validation(
        `Upstash Box has no secret store; pass secret '${secret.name}' with an inline value`
      );
    }
    env[secret.envVar ?? secret.name] = secret.value;
  }
  const labels = encodeLabels({ ...spec.metadata });
  const size = pickSize(spec.resources) ?? opts.size;
  const attachHeaders = toAttachHeaders(spec.network);
  return {
    ...(spec.name ? { name: spec.name } : {}),
    ...(runtime ? { runtime } : {}),
    ...(size ? { size } : {}),
    ...(opts.keepAlive ? { keepAlive: true } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(spec.network ? { networkPolicy: toNetworkPolicy(spec.network) } : {}),
    ...(attachHeaders ? { attachHeaders } : {}),
  };
}

/** TTL in seconds, rounded up and capped at the provider's three-day maximum. */
export function toEphemeralBoxConfig(
  spec: ResolvedSandboxSpec,
  opts: Pick<
    UpstashBoxOptions,
    "runtime" | "size" | "keepAlive" | "experimentalSsh"
  >
): EphemeralBoxConfig {
  if (spec.resources?.shmMB !== undefined) {
    throw validation("Upstash Box cannot configure shared memory (shmMB)");
  }
  if (opts.keepAlive || opts.experimentalSsh) {
    throw validation(
      "ephemeral boxes do not support keepAlive or experimentalSsh"
    );
  }
  if (spec.ports?.length || spec.previewVisibility !== undefined) {
    throw validation("ephemeral boxes do not support ports or previews");
  }
  const maxAge = spec.lifecycle?.maxAgeMs ?? spec.ttlMs;
  if (maxAge !== undefined && (!Number.isFinite(maxAge) || maxAge <= 0)) {
    throw validation("ephemeral maxAgeMs must be finite and greater than zero");
  }
  // Box deletes an ephemeral box when its TTL expires, and `onIdle` also says
  // what happens at max age: "pause"/"stop" would silently destroy the box.
  // "destroy" is exactly what the TTL does, but only with a max age: without
  // one, idle boxes pause instead (toBoxConfig rejects that "destroy").
  const onIdle = spec.lifecycle?.onIdle ?? spec.onIdle;
  if (maxAge !== undefined && (onIdle === "pause" || onIdle === "stop")) {
    throw validation(
      `ephemeral boxes are deleted when maxAgeMs expires; onIdle "${onIdle}" cannot be applied (use "destroy" or omit it)`
    );
  }
  // Reuse common validation and mapping without ordinary Box's max-age
  // rejection, and without `onIdle` once a max age makes "destroy" valid.
  const { ttlMs: _ttl, onIdle: _specOnIdle, lifecycle, ...rest } = spec;
  const {
    maxAgeMs: _maxAge,
    onIdle: _lifecycleOnIdle,
    ...idleLifecycle
  } = lifecycle ?? {};
  const config = toBoxConfig(
    {
      ...rest,
      lifecycle: {
        ...idleLifecycle,
        ...(maxAge === undefined && onIdle !== undefined ? { onIdle } : {}),
      },
    },
    opts
  );
  const { keepAlive: _keepAlive, ...common } = config;
  return {
    ...common,
    ...(maxAge === undefined
      ? {}
      : { ttl: Math.min(259_200, Math.ceil(maxAge / 1000)) }),
  };
}

/** GET/list include these fields although BoxData itself omits them in 0.8.1. */
function isEphemeralData(data: BoxData): data is EphemeralBoxData {
  return (
    "ephemeral" in data &&
    data.ephemeral === true &&
    "expires_at" in data &&
    typeof data.expires_at === "number" &&
    Number.isFinite(data.expires_at)
  );
}

/** Language hint → Box `exec.code` language. */
export function toCodeLanguage(
  language: string | undefined
): "js" | "ts" | "python" {
  switch ((language ?? "python").toLowerCase()) {
    case "python":
    case "python3":
    case "py": {
      return "python";
    }
    case "js":
    case "javascript":
    case "node": {
      return "js";
    }
    case "ts":
    case "typescript": {
      return "ts";
    }
    default: {
      throw validation(
        `Upstash Box runs python, js and ts code (got ${JSON.stringify(language)})`
      );
    }
  }
}

/** Deterministic box name from an idempotency key (retries reuse it). */
export async function nameFromKey(key: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key)
  );
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sbox-${hex.slice(0, 16)}`;
}

/** Box signal names are bare (`KILL`, not `SIGKILL`). */
function toSignal(signal: string | undefined): string {
  return (signal ?? "KILL").trim().toUpperCase().replace(/^SIG/, "");
}

function toInfo(
  d: BoxData,
  raw: unknown,
  known?: Record<string, string>
): SandboxInfo {
  return {
    createdAt: new Date(d.created_at * 1000),
    id: d.id,
    metadata: decodeLabels(d.labels, known),
    ...(d.name ? { name: d.name } : {}),
    provider: PROVIDER,
    raw,
    state: mapBoxStatus(d.status),
  };
}

function toSnapshotRef(s: Snapshot): SnapshotRef {
  return {
    createdAt: new Date(s.created_at * 1000),
    id: s.id,
    includesMemory: false,
    name: s.name,
    provider: PROVIDER,
    raw: s,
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

/** Fresh `BoxData` for a box (name, labels, status, created_at). */
function fetchData(box: Box): Promise<BoxData> {
  return box._request<BoxData>("GET", `/v2/box/${box.id}`);
}

// --------------------------------------------------------------------------
// live sessions → DriverExec
// --------------------------------------------------------------------------

interface SessionStart {
  cmd: string;
  cwd?: string;
  env?: Record<string, string>;
  tty?: boolean;
  cols?: number;
  rows?: number;
}

function envList(
  env: Record<string, string> | undefined
): string[] | undefined {
  if (!env || Object.keys(env).length === 0) {
    return undefined;
  }
  return Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

/** A command whose signal was aborted before launch: it never runs. */
function abortedProcess(id: string): DriverProcess {
  const q = new AsyncQueue<OutputEvent>();
  q.fail(
    new SandboxError("Provider", "command aborted before it started", {
      aborted: true,
      provider: PROVIDER,
      retryable: false,
    })
  );
  return {
    [Symbol.asyncIterator]: () => q.iterator(),
    id,
    async kill() {
      // nothing is running
    },
    pid: Promise.resolve(id),
  };
}

/** `BoxData.network_policy` (wire shape) → SDK `NetworkPolicy`. */
export function fromDataPolicy(
  p: BoxData["network_policy"] | undefined
): NetworkPolicy {
  if (!p || p.mode === "allow-all") {
    return { mode: "allow-all" };
  }
  if (p.mode === "deny-all") {
    return { mode: "deny-all" };
  }
  return {
    mode: "custom",
    ...(p.allowed_domains?.length ? { allowedDomains: p.allowed_domains } : {}),
    ...(p.allowed_cidrs?.length ? { allowedCidrs: p.allowed_cidrs } : {}),
    ...(p.denied_cidrs?.length ? { deniedCidrs: p.denied_cidrs } : {}),
  };
}

/** Bridge a Box live session into the core's DriverExec event stream. */
function bridgeSession(
  box: AnyBox,
  start: SessionStart,
  id: string,
  onDone?: () => void
): DriverExec & { ready: Promise<ExecSessionHandle> } {
  const q = new AsyncQueue<OutputEvent>();
  const outDec = new TextDecoder();
  const errDec = new TextDecoder();
  let killed = false;
  let settled = false;
  const finish = (ev: { exitCode: number } | { error: SandboxError }): void => {
    if (settled) {
      return;
    }
    settled = true;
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
    } else {
      q.push({ exitCode: ev.exitCode, type: "exit" });
      q.close();
    }
    onDone?.();
  };
  const env = envList(start.env);
  const ready = box.exec.session({
    cmd: start.cmd,
    ...(start.cwd ? { cwd: start.cwd } : {}),
    ...(env ? { env } : {}),
    ...(start.tty ? { tty: true } : {}),
    ...(start.cols ? { cols: start.cols } : {}),
    ...(start.rows ? { rows: start.rows } : {}),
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
  void (async () => {
    let session: ExecSessionHandle;
    try {
      session = await ready;
    } catch (error) {
      finish({ error: wrap(error) });
      return;
    }
    const code = await session.wait();
    if (code >= 0) {
      finish({ exitCode: code });
    } else if (killed) {
      // Forced teardown after our kill: report it like a SIGKILL.
      finish({ exitCode: 137 });
    } else {
      finish({
        error: new SandboxError(
          "Provider",
          `Upstash Box session for '${start.cmd}' ended without an exit code`,
          { provider: PROVIDER, retryable: true }
        ),
      });
    }
  })();
  return {
    [Symbol.asyncIterator]: () => q.iterator(),
    async closeStdin() {
      (await ready).endStdin();
    },
    async kill(signal?: string) {
      const session = await ready.catch(() => undefined);
      if (!session || settled) {
        return;
      }
      killed = true;
      session.kill(toSignal(signal));
      // If the box never reports an exit, hang up ourselves.
      const timer = setTimeout(() => {
        if (!settled) {
          session.close();
        }
      }, KILL_GRACE_MS);
      timer.unref?.();
    },
    // The core addresses processes by this id (killProcess, list).
    pid: Promise.resolve(id),
    ready,
    async writeStdin(data: Uint8Array) {
      (await ready).write(data);
    },
  };
}

interface HandleInit {
  name?: string;
  /** Metadata this process created the box with (decodes hashed labels). */
  metadata?: Record<string, string>;
  /** Creation-time preview default; "private" makes every expose private. */
  previewVisibility?: "public" | "private";
}

function handleInit(spec: ResolvedSandboxSpec): HandleInit {
  return {
    ...(spec.metadata ? { metadata: spec.metadata } : {}),
    ...(spec.previewVisibility
      ? { previewVisibility: spec.previewVisibility }
      : {}),
  };
}

// --------------------------------------------------------------------------
// provider
// --------------------------------------------------------------------------

/**
 * Upstash Box provider. Pass `experimentalSsh: true` to enable SSH (and get
 * `sandbox.ssh` in the types); see that option before you do.
 * Pass `ephemeral: true` for TTL-bound boxes with reduced capabilities.
 */
export function upstashBox(
  opts: UpstashBoxOptions & {
    ephemeral: true;
    experimentalSsh?: false;
    keepAlive?: false;
  }
): SandboxProvider<UpstashEphemeralBoxCaps, UpstashEphemeralBoxRaw>;
export function upstashBox(
  opts: UpstashBoxOptions & { ephemeral?: false; experimentalSsh: true }
): SandboxProvider<UpstashBoxSshCaps, UpstashBoxRaw>;
export function upstashBox(
  opts: UpstashBoxOptions & { ephemeral?: false; experimentalSsh?: false }
): SandboxProvider<UpstashBoxCaps, UpstashBoxRaw>;
export function upstashBox(
  opts: UpstashBoxOptions
): SandboxProvider<AnyCaps, AnyBox>;
export function upstashBox(
  opts: UpstashBoxOptions
): SandboxProvider<AnyCaps, AnyBox> {
  {
    // `@upstash/box` falls back to `UPSTASH_BOX_BASE_URL` when unset.
    assertSecureBaseUrl(opts.baseUrl ?? envValue("UPSTASH_BOX_BASE_URL"), {
      allow: opts.allowInsecureBaseUrl,
      option: "baseUrl",
      provider: PROVIDER,
    });
    const conn: BoxConnectionOptions & { timeout?: number } = {
      apiKey: opts.apiKey,
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.enableTelemetry === undefined
        ? {}
        : { enableTelemetry: opts.enableTelemetry }),
      ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}),
    };
    if (opts.ephemeral && (opts.keepAlive || opts.experimentalSsh)) {
      throw validation(
        "ephemeral boxes do not support keepAlive or experimentalSsh"
      );
    }
    const mapConfig = (spec: ResolvedSandboxSpec) =>
      opts.ephemeral
        ? toEphemeralBoxConfig(spec, opts)
        : toBoxConfig(spec, opts);
    const readData = async (box: AnyBox): Promise<BoxData> => {
      if ("_request" in box) return fetchData(box);
      const { Box: BoxCtor } = await loadBox();
      return fetchData(await BoxCtor.get(box.id, conn));
    };
    const sshHost = new URL(opts.baseUrl ?? DEFAULT_BASE_URL).hostname;

    const makeHandle = (
      box: AnyBox,
      init: HandleInit = {}
    ): DriverHandle<AnyBox> => {
      const { name, metadata: knownMetadata, previewVisibility } = init;
      let counter = 0;
      const procs = new Map<string, { exec: DriverExec; cmd: string }>();
      /** Private previews this handle created: Box returns a token only once. */
      const privatePreviews = new Map<number, Preview>();

      const startCommand = (
        cmd: string,
        execOpts: ExecOptions,
        id: string,
        track: boolean
      ): DriverProcess => {
        if (execOpts.user) {
          throw validation(
            "Upstash Box runs commands as the box user; prefix 'sudo' instead of setting exec user"
          );
        }
        if (execOpts.signal?.aborted) {
          return abortedProcess(id);
        }
        let detach = (): void => undefined;
        const bridge = bridgeSession(
          box,
          {
            cmd,
            ...(execOpts.cwd ? { cwd: execOpts.cwd } : {}),
            ...(execOpts.env ? { env: execOpts.env } : {}),
          },
          id,
          () => {
            procs.delete(id);
            detach();
          }
        );
        if (track) {
          procs.set(id, { cmd, exec: bridge });
        }
        bridge.ready.catch(() => {
          /* surfaced through the event stream */
        });
        const { signal } = execOpts;
        if (signal) {
          const onAbort = (): void => void bridge.kill("KILL");
          signal.addEventListener("abort", onAbort, { once: true });
          // A long-lived signal must not keep finished commands alive.
          detach = () => signal.removeEventListener("abort", onAbort);
        }
        return { ...bridge, id };
      };

      const bootFromSnapshot = async (
        source: Box,
        snapshotId: string,
        networkPolicy: NetworkPolicy
      ): Promise<Box> => {
        const { Box: BoxCtor } = await loadBox();
        return BoxCtor.fromSnapshot(snapshotId, {
          ...conn,
          networkPolicy,
          size: source.size,
          ...(source.keepAlive ? { keepAlive: true } : {}),
        });
      };

      const assertPausable = (): void => {
        if ("keepAlive" in box && box.keepAlive) {
          throw validation(
            "keep-alive boxes cannot be paused or resumed on Upstash Box"
          );
        }
      };

      const takeSnapshot = async (name?: string): Promise<Snapshot> =>
        box.snapshot({
          name:
            name ??
            `sbox-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        });

      const handle: DriverHandle<AnyBox> = {
        async deleteSnapshot(ref: string) {
          await box.deleteSnapshot(ref);
        },
        async destroy() {
          for (const { exec } of procs.values()) {
            void exec.kill("KILL").catch(() => undefined);
          }
          try {
            await box.delete();
          } catch (error) {
            const mapped = wrap(error);
            if (mapped.code !== "NotFound") {
              throw mapped;
            }
          }
        },
        exec: (cmd: string, execOpts: ExecOptions): DriverExec =>
          startCommand(cmd, execOpts, `exec-${++counter}`, false),
        async getInfo() {
          return toInfo(await readData(box), box, knownMetadata);
        },
        id: box.id,
        async killProcess(processId: string, signal: string | undefined) {
          const local = procs.get(processId);
          if (!local) {
            throw new SandboxError(
              "NotFound",
              `no running process ${processId} started from this handle`,
              { provider: PROVIDER }
            );
          }
          await local.exec.kill(signal);
        },
        async listDir(path: string): Promise<DirEntry[]> {
          const entries = await box.files.list(path);
          return entries.map((e) => ({
            name: e.name,
            path: e.path || joinPath(path, e.name),
            type: e.is_dir ? "dir" : "file",
          }));
        },
        async listProcesses(): Promise<ProcessInfo[]> {
          return [...procs.entries()].map(([id, p]) => ({ cmd: p.cmd, id }));
        },
        async listSnapshots(): Promise<SnapshotRef[]> {
          const list = await box.listSnapshots();
          return list
            .filter((s) => s.status === "ready")
            .map((s) => toSnapshotRef(s));
        },
        async mkdir(path: string, recursive: boolean) {
          await box.files.mkdir(path, { parents: recursive });
        },
        ...(name ? { name } : {}),
        raw: box,
        async readFile(path: string): Promise<Uint8Array> {
          return base64ToBytes(
            await box.files.read(path, { encoding: "base64" })
          );
        },
        async remove(path: string, recursive: boolean) {
          try {
            await box.files.remove(path, { recursive });
          } catch (error) {
            if (wrap(error).code !== "NotFound") {
              throw error;
            }
          }
        },
        async rename(from: string, to: string) {
          await box.files.rename(from, to);
        },
        async runCode(code, ropts): Promise<CodeExecution> {
          const run = await box.exec.code({
            code,
            lang: toCodeLanguage(ropts.language),
          });
          const { stdout, stderr } = run;
          if (stdout) {
            ropts.onStdout?.(stdout);
          }
          if (stderr) {
            ropts.onStderr?.(stderr);
          }
          const failed = run.status === "failed" || (run.exitCode ?? 0) !== 0;
          const lastLine =
            stderr.trim().split("\n").at(-1) ?? `exit code ${run.exitCode}`;
          const m = /^(\w*(?:Error|Exception))\b:?\s*(.*)$/.exec(lastLine);
          return {
            logs: {
              stderr: stderr ? [stderr] : [],
              stdout: stdout ? [stdout] : [],
            },
            results: [],
            ...(failed
              ? {
                  error: {
                    name: m?.[1] ?? "Error",
                    traceback: stderr,
                    value: m?.[2] ?? (lastLine || `exit code ${run.exitCode}`),
                  },
                }
              : {}),
          };
        },
        async snapshot(sopts: SnapshotOptions): Promise<SnapshotRef> {
          if (sopts.mode === "memory") {
            throw validation(
              "Upstash Box snapshots capture the filesystem only (mode 'memory' is unsupported)"
            );
          }
          return toSnapshotRef(await takeSnapshot(sopts.name));
        },
        spawn: (cmd: string, execOpts: ExecOptions): DriverProcess =>
          startCommand(cmd, execOpts, `proc-${++counter}`, true),
        async stat(path: string): Promise<FileInfo> {
          const s = await box.files.stat(path, { follow: true });
          return {
            mtime: new Date(s.mod_time),
            path,
            size: s.size,
            type:
              s.type === "directory"
                ? "dir"
                : s.type === "symlink"
                  ? "symlink"
                  : "file",
          };
        },
        async upload(path: string, data: FileBody) {
          await box.files.write({
            content: bytesToBase64(await toBytes(data)),
            encoding: "base64",
            path,
          });
        },
        async writeFile(path: string, data: Uint8Array) {
          await box.files.write({
            content: bytesToBase64(data),
            encoding: "base64",
            path,
          });
        },
      };
      if ("keepAlive" in box) {
        Object.assign(handle, {
          async createPty(popts: PtyOptions): Promise<DriverPty> {
            if (popts.user) {
              throw validation(
                "Upstash Box runs terminals as the box user; per-PTY user is not supported"
              );
            }
            const ptyId = `pty-${++counter}`;
            const out = new AsyncQueue<Uint8Array>();
            const env = envList(popts.env);
            const session = await box.exec.session({
              cmd: popts.cmd ?? "bash -l",
              tty: true,
              ...(popts.cwd ? { cwd: popts.cwd } : {}),
              ...(env ? { env } : {}),
              ...(popts.cols ? { cols: popts.cols } : {}),
              ...(popts.rows ? { rows: popts.rows } : {}),
              onStdout: (chunk) => out.push(new Uint8Array(chunk)),
            });
            let killed = false;
            const exited = session.wait().then((code) => {
              if (code >= 0) {
                out.close();
                return code;
              }
              if (killed) {
                out.close();
                return 137;
              }
              const error = new SandboxError(
                "Provider",
                "Upstash Box terminal disconnected without an exit code",
                { provider: PROVIDER, retryable: true }
              );
              out.fail(error);
              throw error;
            });
            exited.catch(() => {
              /* surfaced through output and wait() */
            });
            return {
              id: ptyId,
              async kill() {
                killed = true;
                session.kill("KILL");
                session.close();
              },
              output: { [Symbol.asyncIterator]: () => out.iterator() },
              async resize(cols: number, rows: number) {
                session.resize(rows, cols);
              },
              wait: () => exited,
              async write(data: Uint8Array) {
                session.write(data);
              },
            };
          },
          async createSsh(): Promise<SshCredentials> {
            return {
              command: `ssh ${box.id}@${sshHost}`,
              host: sshHost,
              // Box SSH authenticates with the account's Box API key.
              password: opts.apiKey,
              port: 22,
              privateKey: "",
              user: box.id,
            };
          },
          async exposePort(
            port: number,
            eopts: { private?: boolean }
          ): Promise<Preview> {
            // A sandbox created private stays private: the core can't tell an
            // omitted visibility from an explicit "public".
            const isPrivate = eopts.private || previewVisibility === "private";
            if (isPrivate) {
              const cached = privatePreviews.get(port);
              if (cached) {
                return cached;
              }
              // Re-requesting a token rotates it and breaks whoever holds the
              // old one, so never do that implicitly.
              const { publicURLs } = await box.listPublicURLs();
              if (
                publicURLs.some(
                  (p) => p.port === port && (p.bearer_token || p.basic_auth)
                )
              ) {
                throw new SandboxError(
                  "Conflict",
                  `port ${port} already has a protected URL whose token this handle doesn't hold; unexpose it first to issue a new one`,
                  { provider: PROVIDER }
                );
              }
            }
            const pub = await box.getPublicURL(port, {
              ...(isPrivate ? { bearerToken: true } : {}),
            });
            if (isPrivate && !pub.token) {
              throw new SandboxError(
                "Provider",
                `Upstash Box returned no bearer token for private port ${port}`,
                { provider: PROVIDER }
              );
            }
            if (isPrivate && pub.token) {
              const preview: Preview = {
                auth: {
                  headers: { Authorization: `Bearer ${pub.token}` },
                  type: "header",
                },
                port: pub.port,
                url: pub.url,
              };
              privatePreviews.set(port, preview);
              return preview;
            }
            return { auth: { type: "public" }, port: pub.port, url: pub.url };
          },
          async fork(count: number): Promise<DriverHandle<AnyBox>[]> {
            // Snapshots don't carry the network policy: read it fresh and fail
            // the fork rather than boot children with open egress.
            const networkPolicy = fromDataPolicy(
              (await fetchData(box)).network_policy
            );
            const snap = await takeSnapshot();
            const settled = await Promise.allSettled(
              Array.from({ length: count }, () =>
                bootFromSnapshot(box, snap.id, networkPolicy)
              )
            );
            // The snapshot was only a vehicle for the fork.
            await box.deleteSnapshot(snap.id).catch(() => undefined);
            const failed = settled.find((r) => r.status === "rejected");
            if (failed) {
              // Don't leak children the caller will never get handles for.
              await Promise.allSettled(
                settled.map((r) =>
                  r.status === "fulfilled" ? r.value.delete() : undefined
                )
              );
              throw wrap(failed.reason);
            }
            return settled.map((r) =>
              makeHandle((r as PromiseFulfilledResult<Box>).value, {
                ...(previewVisibility ? { previewVisibility } : {}),
              })
            );
          },
          async listPorts(): Promise<Preview[]> {
            const { publicURLs } = await box.listPublicURLs();
            // Box returns a bearer token only when a URL is created, so list a
            // protected URL only when this handle created it (and holds it).
            const out: Preview[] = [];
            for (const p of publicURLs) {
              if (!p.bearer_token && !p.basic_auth) {
                out.push({
                  auth: { type: "public" },
                  port: p.port,
                  url: p.url,
                });
              } else {
                const mine = privatePreviews.get(p.port);
                if (mine) {
                  out.push(mine);
                }
              }
            }
            return out;
          },
          async pause() {
            assertPausable();
            await box.pause();
          },
          async resume() {
            assertPausable();
            await box.resume();
          },
          async setEgressPolicy(policy: EgressPolicy) {
            if (policy.inject?.length) {
              throw validation(
                "Upstash Box sets injected headers at creation only; pass network.inject to create()"
              );
            }
            await box.updateNetworkPolicy(toNetworkPolicy(policy));
          },
          async unexposePort(port: number) {
            privatePreviews.delete(port);
            try {
              await box.deletePublicURL(port);
            } catch (error) {
              if (wrap(error).code !== "NotFound") {
                throw error;
              }
            }
          },
        } satisfies Partial<DriverHandle<AnyBox>>);
      }
      if (!opts.experimentalSsh) {
        // Presence must match the `ssh` capability.
        delete handle.createSsh;
      }
      return handle;
    };

    const getBox = async (idOrName: string): Promise<AnyBox> => {
      const { Box: BoxCtor, EphemeralBox: EphemeralCtor } = await loadBox();
      const box = await BoxCtor.get(idOrName, conn);
      const data = await fetchData(box);
      const ephemeral = "ephemeral" in data && data.ephemeral === true;
      if (ephemeral !== Boolean(opts.ephemeral)) {
        throw new SandboxError(
          "Conflict",
          "box belongs to the other Upstash Box mode",
          { provider: PROVIDER }
        );
      }
      if (!ephemeral) return box;
      if (!isEphemeralData(data))
        throw validation("ephemeral box has no valid expires_at");
      return new EphemeralCtor(box, data.expires_at);
    };

    /** Look a box up by id or name; undefined when it does not exist. */
    const findBox = async (idOrName: string): Promise<AnyBox | undefined> => {
      try {
        return await getBox(idOrName);
      } catch (error) {
        if (wrap(error).code === "NotFound") {
          return undefined;
        }
        throw error;
      }
    };

    /**
     * The box named `name`, created from `spec` if absent. Box names are
     * unique, so a concurrent caller that loses the create race gets a
     * Conflict and converges on the winner's box.
     */
    const findOrCreate = async (
      spec: ResolvedSandboxSpec,
      name: string
    ): Promise<AnyBox> => {
      const existing = await findBox(name);
      if (existing) {
        return existing;
      }
      try {
        return await createBox(spec, name);
      } catch (error) {
        if (wrap(error).code === "Conflict") {
          const winner = await findBox(name);
          if (winner) {
            return winner;
          }
        }
        throw error;
      }
    };

    const createBox = async (
      spec: ResolvedSandboxSpec,
      name: string | undefined
    ): Promise<AnyBox> => {
      const { Box: BoxCtor, EphemeralBox: EphemeralCtor } = await loadBox();
      const config = {
        ...mapConfig({ ...spec, ...(name ? { name } : {}) }),
        ...conn,
      };
      if (opts.ephemeral) {
        return spec.fromSnapshot
          ? EphemeralCtor.fromSnapshot(spec.fromSnapshot, config)
          : EphemeralCtor.create(config);
      }
      return spec.fromSnapshot
        ? BoxCtor.fromSnapshot(spec.fromSnapshot, config)
        : BoxCtor.create(config);
    };

    const provider: SandboxProvider<AnyCaps, AnyBox> = {
      capabilities: opts.ephemeral
        ? UPSTASH_EPHEMERAL_BOX_CAPS
        : opts.experimentalSsh
          ? UPSTASH_BOX_SSH_CAPS
          : UPSTASH_BOX_CAPS,
      async connect(id: string, _ctx: CallContext) {
        return makeHandle(await getBox(id));
      },
      async create(spec: ResolvedSandboxSpec, ctx: CallContext) {
        // Validate before any network call so bad specs fail fast.
        mapConfig(spec);
        const init = handleInit(spec);
        if (spec.name || !ctx.idempotencyKey) {
          const box = await createBox(spec, spec.name);
          return makeHandle(box, {
            ...init,
            ...(spec.name ? { name: spec.name } : {}),
          });
        }
        // A retry of the same create reuses the box the first attempt made.
        const derived = await nameFromKey(ctx.idempotencyKey);
        return makeHandle(await findOrCreate(spec, derived), init);
      },
      flags: opts.ephemeral ? UPSTASH_EPHEMERAL_BOX_FLAGS : UPSTASH_BOX_FLAGS,
      async getOrCreate(spec, _ctx) {
        mapConfig(spec);
        return makeHandle(await findOrCreate(spec, spec.name), {
          ...handleInit(spec),
          name: spec.name,
        });
      },
      async *list(filter: ListFilter | undefined, _ctx: CallContext) {
        const { Box: BoxCtor } = await loadBox();
        const firstLabel = filter?.metadata
          ? Object.entries(filter.metadata)
              .map(([k, v]) => labelFor(k, v))
              .at(0)
          : undefined;
        const boxes = await BoxCtor.list({
          ...conn,
          ...(firstLabel ? { label: firstLabel } : {}),
        });
        let n = 0;
        for (const d of boxes) {
          const ephemeral = "ephemeral" in d && d.ephemeral === true;
          if (ephemeral !== Boolean(opts.ephemeral)) continue;
          if (filter?.metadata && !matchesMetadata(d.labels, filter.metadata)) {
            continue;
          }
          // Matched entries are known exactly, so hashed ones decode too.
          const info = toInfo(d, d, filter?.metadata);
          if (info.state === "destroyed") {
            continue;
          }
          if (filter?.state && info.state !== filter.state) {
            continue;
          }
          if (filter?.limit !== undefined && n >= filter.limit) {
            return;
          }
          n++;
          yield info;
        }
      },
      mapError: mapUpstashBoxError,
      name: PROVIDER,
      async verify(_ctx: CallContext) {
        const { Box: BoxCtor } = await loadBox();
        await BoxCtor.listEnv(conn);
        return undefined;
      },
    };
    return provider;
  }
}
