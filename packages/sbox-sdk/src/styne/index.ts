/**
 * `sbox-sdk/styne` — adapter for Styne (https://styne.ai/sandboxes): Linux
 * microVMs with their own kernel, disk and network, restored from warm pools.
 *
 * The adapter speaks Styne's sandbox REST API (`https://api.styne.ai`) through
 * the small typed client in `./client.ts`: pure `fetch`, no peer dependency.
 * The official `styne-sdk` package targets the `/v1` API, which has no volume
 * routes and no `image` or `volumeMounts` on create, and exposes no process
 * signal, stdin, absolute timeout or metrics call, so it can't carry volumes,
 * container images, `killProcess` or `stdin`.
 *
 * - exec is `POST /sandboxes/{id}/exec`, an NDJSON stream (`started`,
 *   base64 `stdout`/`stderr`, `exit`) with native cwd, env, user and timeout.
 * - spawn starts a detached command (`POST /commands`, `detached: true`) and
 *   follows `GET /commands/{pid}/stream`; stdin goes to `/commands/{pid}/input`
 *   and kill to `DELETE /commands/{pid}?signal=`.
 * - `pause()` keeps memory, processes and files (tier `memory` by default);
 *   `snapshot()` saves memory and disk under a name that seeds new sandboxes;
 *   `fork()` copies a running sandbox into children.
 * - Ports are token-gated (`e2b-traffic-access-token`) until exposed public.
 * - Egress rules (internet on or off, allow and deny lists of hosts and CIDRs)
 *   are set on create and replaced live with `PUT /sandboxes/{id}/network`.
 * - Volumes are ext4 disks that outlive sandboxes (`/volumes`, `volumeMounts`).
 * - Templates: any public image on Docker Hub, ghcr.io or quay.io, or a saved
 *   snapshot. Styne prepares an image on its first create, so a template id is
 *   self-describing and needs no build call.
 */
import {
  assertEnvKeys,
  assertSecureBaseUrl,
  AsyncQueue,
  base64ToBytes,
  bytesToBase64,
  defineProvider,
  SandboxError,
  SBOX_NAME_KEY,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverProcess,
  DriverTemplates,
  DriverVolumes,
  EgressPolicy,
  ExecOptions,
  FileBody,
  ListFilter,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  ResourceSpec,
  SandboxErrorCode,
  SandboxInfo,
  SandboxMetrics,
  SandboxProvider,
  SandboxState,
  SizePreset,
  SnapshotOptions,
  SnapshotRef,
  TemplateRef,
  VolumeInfo,
} from "../adapter/index.js";
import {
  errorFields,
  ndjson,
  StyneApiError,
  StyneClient,
  TRAFFIC_TOKEN_HEADER,
} from "./client.js";
import type {
  StyneCommand,
  StyneCreated,
  StyneCreateNetwork,
  StyneCreateSandbox,
  StyneFrame,
  StyneNetworkRules,
  StynePort,
  StyneSandbox,
  StyneSize,
  StyneVolume,
} from "./client.js";

export {
  DEFAULT_API_URL,
  StyneApiError,
  StyneClient,
  TRAFFIC_TOKEN_HEADER,
} from "./client.js";
export type * from "./client.js";

export interface StyneOptions {
  /** API key. Default: `process.env.STYNE_API_KEY`. */
  apiKey?: string;
  /** Sandbox API base. Default `https://api.styne.ai`. */
  apiUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  /**
   * Template when `spec.template` is unset. Default: Styne's own (`default`,
   * alias `base`, 4 vCPU / 8 GiB), or the size `spec.resources` asks for.
   */
  template?: string;
  /**
   * Default region: `ash` (US East). `ams` is accepted and served in Ashburn
   * for now. Default: `process.env.STYNE_REGION`, else the account default.
   */
  region?: string;
  /**
   * Tier of `pause()`: `memory` (default; fastest resume), `standby` (memory
   * and disk on the node's disk) or `archived` (also in object storage).
   */
  pauseTier?: "memory" | "standby" | "archived";
  /** How long a create waits for a new container image to be prepared. Default 10 min. */
  imageWaitMs?: number;
  /** Override the transport (testing). Defaults to the client's fetch. */
  fetch?: typeof fetch;
}

export const STYNE_CAPS = {
  background: "native", // detached commands, followed by pid
  codeInterpreter: "unsupported", // POST /code's answer is not documented on this API
  egressControl: "native", // PUT /network replaces the rules of a running sandbox
  exposePort: "native",
  filesUpload: "native", // PUT /files, raw bytes, folders created
  filesWatch: "unsupported",
  fork: "native", // memory + disk, 1 to 1000 children
  gpu: "unsupported",
  killProcess: "native", // DELETE /commands/{pid}?signal=
  list: "native",
  metrics: "native",
  pause: "native", // memory, processes and files kept
  privatePreview: "native", // token-gated ports (header)
  proxiedFetch: "native",
  pty: "unsupported", // exec takes a pty, but input and resize need a streamed request body
  region: "native",
  secretsVault: "unsupported",
  setTimeout: "native", // POST /timeout, a new lifetime from now
  snapshot: "native", // memory + disk, named
  ssh: "unsupported", // needs your own OpenSSH key pair (POST /ssh-keys)
  statefulKernel: "unsupported",
  stdin: "native", // text through /commands/{pid}/input
  stop: "unsupported", // use pause
  streaming: "native", // NDJSON exec stream
  templateBuild: "native", // public images and snapshots; prepared by Styne on first create
  volumes: "native",
} as const satisfies CapabilityMap;

export type StyneCaps = typeof STYNE_CAPS;

const GIB = 1024;

/** Styne's sizes (https://docs.styne.ai/limits#sandbox-sizes). */
export const STYNE_SIZES: Record<
  SizePreset,
  Required<Pick<ResourceSpec, "vcpus" | "memoryMB" | "diskMB">>
> = {
  large: { diskMB: 111 * GIB, memoryMB: 16 * GIB, vcpus: 8 },
  medium: { diskMB: 51 * GIB, memoryMB: 8 * GIB, vcpus: 4 },
  small: { diskMB: 51 * GIB, memoryMB: 4 * GIB, vcpus: 2 },
  xlarge: { diskMB: 251 * GIB, memoryMB: 32 * GIB, vcpus: 16 },
};

/** sbox preset -> Styne's `size` name. */
const SIZE_NAME: Record<SizePreset, StyneSize> = {
  large: "large",
  medium: "default",
  small: "small",
  xlarge: "xlarge",
};

const STYNE_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: false,
  preservesMemoryOnPause: true,
  // Token-gated ports read the token from a header; `?token=` is documented
  // for WebSocket upgrades only, so a browser page can't open a private port.
  previewBrowserAuth: false,
  previewModel: "subdomain",
  resumeChangesId: false,
  templateSources: ["image", "snapshot"],
  idempotency: "best-effort", // Idempotency-Key header + key tag looked up on retry
  limits: {
    idleTimeoutStepMs: 1000,
    maxAgeStepMs: 1000,
    maxPorts: 32,
    minIdleTimeoutMs: 1000,
    minMaxAgeMs: 1000,
  },
  sizes: STYNE_SIZES,
  specSupport: {
    diskMB: "approximate", // snapped to a size; a template, snapshot or image keeps its own
    gpu: "rejected",
    idleTimeoutMs: "approximate", // whole seconds, at most 3600; the sandbox sleeps
    maxAgeMs: "approximate", // whole seconds, at most 86 400
    memoryMB: "approximate",
    shmMB: "ignored",
    vcpus: "approximate",
  },
};

const P = "styne";
const ENV_KEY = "STYNE_API_KEY";
const ENV_REGION = "STYNE_REGION";
/** Metadata key holding a hash of the create idempotency key. */
export const IDEM_KEY = "sbox-idem";
const TPL_PREFIX = "sbox-tpl:";
const MIB = 1024 * 1024;
const MAX_TIMEOUT_S = 86_400;
const MAX_IDLE_S = 3600;
const STREAM_RESUMES = 5;
/** How long a create waits out a `409` for its own in-flight Idempotency-Key. */
const IDEM_WAIT_MS = 60_000;

function fail(code: SandboxErrorCode, message: string): SandboxError {
  return new SandboxError(code, message, { provider: P, retryable: false });
}

function envVar(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

// ---------------------------------------------------------------------------
// states + errors
// ---------------------------------------------------------------------------

/** Map a Styne sandbox `state` to a `SandboxState`. */
export function mapStyneState(state: string | undefined): SandboxState {
  switch (state) {
    case "running": {
      return "running";
    }
    case "paused": {
      return "paused";
    }
    case "starting":
    case "resuming": {
      return "creating";
    }
    case "pausing": {
      return "suspending";
    }
    case "killed":
    case "ended": {
      return "destroyed";
    }
    default: {
      return "unknown";
    }
  }
}

interface CodeRule {
  code: SandboxErrorCode;
  retryable?: boolean;
}

/** `error_code`s from https://docs.styne.ai/errors (and the image/volume pages). */
const CODE_RULES: Record<string, CodeRule> = {
  account_suspended: { code: "Unauthorized" },
  account_throttled: { code: "QuotaExceeded", retryable: true },
  agent_exit: { code: "Provider", retryable: false },
  already_paused: { code: "Conflict" },
  already_running: { code: "Conflict" },
  capacity: { code: "Provider", retryable: true },
  capacity_provisioning: { code: "QuotaExceeded", retryable: true },
  class_not_served: { code: "Validation" },
  command_timeout: { code: "Timeout" },
  conflict: { code: "Conflict" },
  deadline_exceeded: { code: "Timeout" },
  egress_unavailable: { code: "Provider", retryable: true },
  failed_precondition: { code: "Conflict" },
  guaranteed_capacity: { code: "Provider", retryable: true },
  guaranteed_needs_paid: { code: "QuotaExceeded", retryable: false },
  image_and_template: { code: "Validation" },
  image_auth_required: { code: "Validation" },
  image_build_failed: { code: "Provider", retryable: false },
  image_build_rate_limited: { code: "QuotaExceeded", retryable: true },
  image_layer_unsupported: { code: "Validation" },
  image_not_found: { code: "NotFound" },
  image_platform_unsupported: { code: "Validation" },
  image_registry_not_allowed: { code: "Validation" },
  image_registry_unavailable: { code: "Provider", retryable: true },
  image_too_large: { code: "Validation" },
  invalid_argument: { code: "Validation" },
  invalid_image_ref: { code: "Validation" },
  limit_concurrent: { code: "QuotaExceeded", retryable: true },
  limit_hours: { code: "QuotaExceeded", retryable: false },
  limit_rate_day: { code: "QuotaExceeded", retryable: true },
  limit_rate_hour: { code: "QuotaExceeded", retryable: true },
  limit_rate_minute: { code: "QuotaExceeded", retryable: true },
  method_not_allowed: { code: "Validation" },
  name_taken: { code: "Conflict" },
  no_credit_stopped: { code: "QuotaExceeded", retryable: false },
  node_loss: { code: "NotFound" },
  not_found: { code: "NotFound" },
  payment_required: { code: "QuotaExceeded", retryable: false },
  permission_denied: { code: "Unauthorized" },
  plan_required: { code: "QuotaExceeded", retryable: false },
  region_unavailable: { code: "Provider", retryable: true },
  resident_limit: { code: "QuotaExceeded", retryable: false },
  resource_exhausted: { code: "Provider", retryable: true },
  sandbox_ended: { code: "NotFound" },
  sandbox_paused: { code: "Conflict" },
  sandbox_timeout: { code: "NotFound" },
  snapshot_region_mismatch: { code: "Validation" },
  storage_limit: { code: "QuotaExceeded", retryable: false },
  unauthenticated: { code: "Unauthorized" },
  unknown_region: { code: "Validation" },
  unknown_route: { code: "NotFound" },
  upstream_error: { code: "Provider", retryable: true },
  upstream_unavailable: { code: "Provider", retryable: true },
  vm_ended: { code: "NotFound" },
  volume_busy: { code: "Conflict" },
  volume_mount_failed: { code: "Provider", retryable: true },
  volume_mounted: { code: "Conflict" },
  volume_node_mismatch: { code: "Conflict" },
  volume_not_found: { code: "NotFound" },
  volume_region_mismatch: { code: "Validation" },
};

function byStatus(status: number): CodeRule | undefined {
  if (status === 401 || status === 403) {
    return { code: "Unauthorized" };
  }
  if (status === 404 || status === 410) {
    return { code: "NotFound" };
  }
  if (status === 409 || status === 412) {
    return { code: "Conflict" };
  }
  if (status === 402) {
    return { code: "QuotaExceeded", retryable: false };
  }
  if (status === 429) {
    return { code: "QuotaExceeded", retryable: true };
  }
  if (status === 400 || status === 413 || status === 422) {
    return { code: "Validation" };
  }
  if (status === 504) {
    return { code: "Timeout" };
  }
  if (status >= 500) {
    return { code: "Provider", retryable: true };
  }
  return undefined;
}

/** Normalize Styne API errors: by `error_code`, then HTTP status. */
export function mapStyneError(e: unknown): SandboxError | undefined {
  if (e instanceof SandboxError) {
    return e;
  }
  if (!(e instanceof StyneApiError)) {
    return undefined;
  }
  const rule = (e.code ? CODE_RULES[e.code] : undefined) ?? byStatus(e.status);
  if (!rule) {
    return undefined;
  }
  // `quota_exceeded` passes later only when the answer says when.
  const retryable =
    e.code === "quota_exceeded" ? e.retryAfter !== undefined : rule.retryable;
  return new SandboxError(
    e.code === "quota_exceeded" ? "QuotaExceeded" : rule.code,
    e.message,
    {
      cause: e,
      provider: P,
      status: e.status,
      ...(retryable === undefined ? {} : { retryable }),
    }
  );
}

function wrap(e: unknown): SandboxError {
  return mapStyneError(e) ?? SandboxError.wrap(e, P);
}

/** `409` for a request whose Idempotency-Key is still being served. */
function isKeyInFlight(e: unknown): e is StyneApiError {
  return (
    e instanceof StyneApiError &&
    e.status === 409 &&
    (e.code === undefined ||
      e.code === "conflict" ||
      e.code === "idempotency_in_progress")
  );
}

function isStatus(e: unknown, ...statuses: number[]): boolean {
  return e instanceof StyneApiError && statuses.includes(e.status);
}

// ---------------------------------------------------------------------------
// spec mapping (exported for tests)
// ---------------------------------------------------------------------------

/** Smallest Styne size that fits `r`; throws past `xlarge`. */
export function pickSize(r: ResourceSpec): StyneSize {
  for (const preset of ["small", "medium", "large", "xlarge"] as const) {
    const s = STYNE_SIZES[preset];
    if (
      (r.vcpus ?? 0) <= s.vcpus &&
      (r.memoryMB ?? 0) <= s.memoryMB &&
      (r.diskMB ?? 0) <= s.diskMB
    ) {
      return SIZE_NAME[preset];
    }
  }
  throw fail(
    "Validation",
    `no Styne size fits ${JSON.stringify(r)}; the largest is xlarge (16 vCPU, 32 GiB memory, 251 GiB disk)`
  );
}

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

function destinations(
  rule: { domains?: string[]; cidrs?: string[] } | undefined
): string[] {
  return [...(rule?.domains ?? []), ...(rule?.cidrs ?? [])];
}

function rejectInject(policy: EgressPolicy): void {
  if (policy.inject?.length) {
    throw fail(
      "Validation",
      "Styne has no egress header injection; use its AI credentials proxy for model keys"
    );
  }
}

/** `EgressPolicy` -> the body of `PUT /sandboxes/{id}/network`. */
export function toNetworkRules(policy: EgressPolicy): StyneNetworkRules {
  rejectInject(policy);
  const denyOut = destinations(policy.deny);
  if (policy.mode === "block-all") {
    return { allowInternetAccess: false, allowOut: [], denyOut: [] };
  }
  if (policy.mode === "allow-list") {
    // With internet off, only `allowOut` stays reachable (IPv6 closed too).
    return {
      allowInternetAccess: false,
      allowOut: destinations(policy),
      denyOut,
    };
  }
  return { allowInternetAccess: true, allowOut: [], denyOut };
}

/** `EgressPolicy` -> the create fields (`allow_internet_access`, `network`). */
export function toCreateNetwork(
  policy: EgressPolicy
): Pick<StyneCreateSandbox, "allow_internet_access" | "network"> {
  const rules = toNetworkRules(policy);
  const network: StyneCreateNetwork = {
    ...(rules.allowOut.length > 0 ? { allowOut: rules.allowOut } : {}),
    ...(rules.denyOut.length > 0 ? { denyOut: rules.denyOut } : {}),
  };
  return {
    ...(rules.allowInternetAccess ? {} : { allow_internet_access: false }),
    ...(Object.keys(network).length > 0 ? { network } : {}),
  };
}

/** What a template id stands for. */
export interface StyneTemplateSource {
  templateID?: string;
  image?: string;
  snapshot?: string;
  env?: Record<string, string>;
  startCmd?: string;
  readyCmd?: string;
}

function b64url(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function unb64url(text: string): string {
  const std = text.replaceAll("-", "+").replaceAll("_", "/");
  return new TextDecoder().decode(
    base64ToBytes(std + "=".repeat((4 - (std.length % 4)) % 4))
  );
}

/**
 * A template id: a bare image reference when there is nothing else to carry,
 * else `sbox-tpl:<base64url JSON>` with the image or snapshot and extras.
 */
export function encodeTemplate(src: StyneTemplateSource): string {
  const clean = Object.fromEntries(
    Object.entries(src).filter(([, v]) => v !== undefined)
  ) as StyneTemplateSource;
  const keys = Object.keys(clean);
  if (clean.image && keys.length === 1 && /[:/@]/.test(clean.image)) {
    return clean.image;
  }
  return `${TPL_PREFIX}${b64url(JSON.stringify(clean))}`;
}

/**
 * Resolve `spec.template`: an encoded id, a container image (a reference with
 * a `:`, `/` or `@`, such as `python:3.12-slim`), or a Styne template id or
 * alias (`base`, `code`, `small`, ...).
 */
export function decodeTemplate(id: string): StyneTemplateSource {
  if (id.startsWith(TPL_PREFIX)) {
    try {
      return JSON.parse(
        unb64url(id.slice(TPL_PREFIX.length))
      ) as StyneTemplateSource;
    } catch {
      throw fail("Validation", `malformed Styne template id ${id}`);
    }
  }
  return /[:/@]/.test(id) ? { image: id } : { templateID: id };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** `k=v&k2=v2`, the `metadata` filter of `GET /sandboxes`. */
export function encodeMetadataFilter(md: Record<string, string>): string {
  return new URLSearchParams(md).toString();
}

/** A signal name or number -> what `DELETE /commands/{pid}` takes. */
export function toSignal(signal: string | undefined): "15" | "9" {
  const s = (signal ?? "KILL").trim().toUpperCase().replace(/^SIG/, "");
  if (s === "KILL" || s === "9") {
    return "9";
  }
  if (s === "TERM" || s === "15") {
    return "15";
  }
  throw fail(
    "Validation",
    `Styne signals a command with TERM or KILL only (got ${signal})`
  );
}

const SIGNAL_NAME: Record<number, string> = {
  1: "SIGHUP",
  15: "SIGTERM",
  2: "SIGINT",
  9: "SIGKILL",
};

function exitEvent(exit: NonNullable<StyneFrame["exit"]>): OutputEvent {
  const sig = exit.signal ?? 0;
  const code =
    typeof exit.exitCode === "number" && exit.exitCode >= 0
      ? exit.exitCode
      : sig > 0
        ? 128 + sig
        : 1;
  return {
    exitCode: code,
    type: "exit",
    ...(sig > 0 ? { signal: SIGNAL_NAME[sig] ?? String(sig) } : {}),
  };
}

function toInfo(s: StyneSandbox): SandboxInfo {
  const { [IDEM_KEY]: _idem, ...metadata } = s.metadata ?? {};
  const created = s.startedAt ? new Date(s.startedAt) : undefined;
  return {
    ...(created && !Number.isNaN(created.getTime())
      ? { createdAt: created }
      : {}),
    id: s.sandboxID,
    metadata,
    name: metadata[SBOX_NAME_KEY],
    provider: P,
    raw: s,
    state: mapStyneState(s.state),
  };
}

async function toBytes(body: FileBody): Promise<Uint8Array> {
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  return new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true }
    );
  });

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

/** What the adapter keeps about one sandbox; `raw` on the handle. */
export interface StyneRaw {
  sandboxID: string;
  /** The last create/connect/resume answer (carries the traffic token). */
  created: StyneCreated;
}

const factory = defineProvider<StyneCaps, StyneRaw, StyneOptions | undefined>(
  (opts = {}) => {
    assertSecureBaseUrl(opts.apiUrl, {
      allow: opts.allowInsecureBaseUrl,
      option: "apiUrl",
      provider: P,
    });
    const imageWaitMs = opts.imageWaitMs ?? 10 * 60_000;
    const region = (): string | undefined => opts.region ?? envVar(ENV_REGION);

    const client = (ctx: CallContext): StyneClient => {
      const apiKey = opts.apiKey ?? envVar(ENV_KEY);
      if (!apiKey) {
        throw new SandboxError(
          "Unauthorized",
          `styne needs an API key: pass { apiKey } or set ${ENV_KEY}`,
          { provider: P, retryable: false }
        );
      }
      return new StyneClient({
        apiKey,
        apiUrl: opts.apiUrl,
        fetch: opts.fetch ?? ctx.fetch,
        signal: ctx.signal,
      });
    };

    // ---- create --------------------------------------------------------------

    const createBody = (
      spec: ResolvedSandboxSpec,
      src: StyneTemplateSource
    ): StyneCreateSandbox => {
      const r = spec.resources;
      if (r?.gpu || r?.gpuCount) {
        throw fail("Validation", "Styne sandboxes have no GPUs");
      }
      const envVars: Record<string, string> = { ...src.env, ...spec.env };
      for (const s of spec.secrets ?? []) {
        if ((s.mode ?? "env") !== "env") {
          throw fail(
            "Validation",
            `secret '${s.name}': Styne has no egress secret injection`
          );
        }
        if (s.value === undefined) {
          throw fail(
            "Validation",
            `secret '${s.name}': Styne has no secret store; pass \`value\``
          );
        }
        envVars[s.envVar ?? s.name] = s.value;
      }
      assertEnvKeys(envVars);

      const lc = spec.lifecycle;
      const maxAge = lc?.maxAgeMs ?? lc?.idleTimeoutMs ?? spec.ttlMs;
      const timeout = maxAge === undefined ? undefined : seconds(maxAge);
      if (timeout !== undefined && timeout > MAX_TIMEOUT_S) {
        throw fail(
          "Validation",
          `Styne sandboxes live at most ${MAX_TIMEOUT_S} s (got ${timeout} s)`
        );
      }
      const idle =
        lc?.idleTimeoutMs === undefined ? undefined : seconds(lc.idleTimeoutMs);
      if (idle !== undefined && idle > MAX_IDLE_S) {
        throw fail(
          "Validation",
          `Styne's idle sleep is at most ${MAX_IDLE_S} s (got ${idle} s)`
        );
      }
      const onIdle = lc?.onIdle;
      const pauseAtTimeout = onIdle === "pause" || onIdle === "stop";
      if (lc?.autoResume && !pauseAtTimeout) {
        throw fail(
          "Validation",
          'lifecycle.autoResume needs onIdle "pause" on Styne: only a paused sandbox wakes on the next call'
        );
      }
      if (pauseAtTimeout && spec.volumes?.length) {
        throw fail(
          "Validation",
          "a Styne sandbox with a volume is killed, not paused, at its timeout"
        );
      }

      const base: StyneCreateSandbox = {};
      if (src.image) {
        base.image = src.image;
        base.imageOptions = { waitSeconds: 25 };
      } else if (src.snapshot) {
        base.snapshot = src.snapshot;
      } else if (src.templateID) {
        base.templateID = src.templateID;
        if (r?.vcpus !== undefined) {
          base.vcpus = r.vcpus;
        }
        if (r?.memoryMB !== undefined) {
          base.memory_mib = r.memoryMB;
        }
      } else if (
        r &&
        (r.vcpus !== undefined ||
          r.memoryMB !== undefined ||
          r.diskMB !== undefined)
      ) {
        base.size = pickSize(r);
      }
      const reg = spec.region ?? region();
      return {
        ...base,
        metadata: {
          ...spec.metadata,
          ...(spec.name ? { [SBOX_NAME_KEY]: spec.name } : {}),
        },
        ...(Object.keys(envVars).length > 0 ? { envVars } : {}),
        ...(timeout === undefined ? {} : { timeout }),
        ...(idle === undefined ? {} : { idleTimeout: idle }),
        ...(pauseAtTimeout
          ? {
              lifecycle: {
                onTimeout: "pause" as const,
                ...(lc?.autoResume === undefined
                  ? {}
                  : { autoResume: lc.autoResume }),
              },
            }
          : {}),
        ...(spec.network ? toCreateNetwork(spec.network) : {}),
        ...(spec.volumes?.length
          ? {
              volumeMounts: spec.volumes.map((v) => ({
                name: v.id,
                path: v.mountPath,
                ...(v.readOnly ? { readOnly: true } : {}),
              })),
            }
          : {}),
        ...(reg ? { region: reg } : {}),
      };
    };

    /**
     * `POST /sandboxes`, repeating while a new image is prepared (`202`).
     * Each repeat sends a fresh Idempotency-Key (`<key>-<n>`): a `202` made no
     * sandbox, and a server that stored it under the key would replay it.
     */
    const postCreate = async (
      ctx: CallContext,
      body: StyneCreateSandbox,
      idemKey: string | undefined
    ): Promise<StyneCreated> => {
      const deadline = Date.now() + imageWaitMs;
      for (let round = 0; ; round++) {
        const res = await client(ctx).createSandbox(
          body,
          idemKey && round > 0 ? `${idemKey}-${round}` : idemKey
        );
        if (res.status !== 202 && res.body.sandboxID) {
          return res.body;
        }
        if (res.body.error_code !== "image_building" && res.status !== 202) {
          throw new SandboxError(
            "Provider",
            `styne create answered ${res.status} without a sandbox`,
            { provider: P }
          );
        }
        if (Date.now() > deadline) {
          throw new SandboxError(
            "Timeout",
            `image ${body.image ?? ""} was still being prepared after ${Math.round(imageWaitMs / 1000)} s`,
            { provider: P }
          );
        }
        await sleep((res.retryAfter ?? 5) * 1000, ctx.signal);
      }
    };

    // ---- exec ----------------------------------------------------------------

    const startLine = (cmd: string, o: ExecOptions): StyneCommand => ({
      args: ["-c", cmd],
      cmd: "/bin/sh",
      ...(o.cwd ? { cwd: o.cwd } : {}),
      ...(o.env && Object.keys(o.env).length > 0 ? { envs: o.env } : {}),
      ...(o.user ? { user: o.user } : {}),
      ...(o.timeoutMs === undefined
        ? {}
        : { timeoutMs: Math.ceil(o.timeoutMs) }),
    });

    /**
     * Push the frames of one NDJSON stream into `queue`. Resolves `"exit"`
     * once the exit frame came, else `"open"` with the last cursor.
     */
    const pumpFrames = async (
      res: Response,
      queue: AsyncQueue<OutputEvent>,
      decoders: { stdout: TextDecoder; stderr: TextDecoder },
      onPid: (pid: string) => void
    ): Promise<{ done: boolean; cursor?: string }> => {
      let cursor: string | undefined;
      let exit: OutputEvent | undefined;
      let timedOut = false;
      for await (const f of ndjson<StyneFrame>(res.body)) {
        if (f.cursor !== undefined) {
          cursor = f.cursor;
        }
        if (f.started) {
          onPid(String(f.started.pid));
        }
        for (const type of ["stdout", "stderr"] as const) {
          const chunk = f[type];
          if (typeof chunk === "string") {
            const data = decoders[type].decode(base64ToBytes(chunk), {
              stream: true,
            });
            if (data) {
              queue.push({ data, type });
            }
          }
        }
        if (f.exit) {
          timedOut = f.exit.timedOut === true;
          exit = exitEvent(f.exit);
        }
        if (f.error) {
          const fields = errorFields(f.error);
          // A timeout's `command_timeout` line follows its exit line.
          if (!(exit && timedOut && fields.code === "command_timeout")) {
            throw new StyneApiError(
              fields.status ?? 500,
              fields.code,
              `styne command stream: ${fields.code ?? "error"}${fields.message ? `: ${fields.message}` : ""}`,
              { origin: fields.origin, requestId: fields.requestId }
            );
          }
        }
      }
      if (!exit) {
        return { cursor, done: false };
      }
      for (const type of ["stdout", "stderr"] as const) {
        const tail = decoders[type].decode();
        if (tail) {
          queue.push({ data: tail, type });
        }
      }
      if (timedOut) {
        throw new SandboxError("Timeout", "command ran past its timeoutMs", {
          provider: P,
          timedOut: true,
        });
      }
      queue.push(exit);
      return { done: true };
    };

    // ---- handle --------------------------------------------------------------

    const makeHandle = (initial: StyneCreated): DriverHandle<StyneRaw> => {
      const id = initial.sandboxID;
      const raw: StyneRaw = { created: initial, sandboxID: id };

      const remember = (c: StyneCreated | undefined): void => {
        if (c?.sandboxID === id) {
          raw.created = {
            ...raw.created,
            ...c,
            trafficAccessToken:
              c.trafficAccessToken ?? raw.created.trafficAccessToken,
          };
        }
      };

      const decoders = () => ({
        stderr: new TextDecoder(),
        stdout: new TextDecoder(),
      });

      /** Follow a detached command until its exit, resuming at the cursor. */
      const follow = (
        ctx: CallContext,
        pid: string,
        queue: AsyncQueue<OutputEvent>
      ): void => {
        void (async () => {
          const dec = decoders();
          let cursor: string | undefined;
          try {
            for (let resumes = 0; ; resumes++) {
              const res = await client(ctx).streamCommand(id, pid, cursor);
              const r = await pumpFrames(res, queue, dec, () => {
                /* pid known */
              });
              if (r.done) {
                queue.close();
                return;
              }
              cursor = r.cursor ?? cursor;
              if (resumes >= STREAM_RESUMES) {
                throw new SandboxError(
                  "Provider",
                  `the output stream of command ${pid} ended without an exit`,
                  { provider: P }
                );
              }
            }
          } catch (error) {
            queue.fail(wrap(error));
          }
        })();
      };

      const process = (ctx: CallContext, pid: string): DriverProcess => {
        const queue = new AsyncQueue<OutputEvent>();
        follow(ctx, pid, queue);
        return {
          async closeStdin() {
            await client(ctx).commandInput(id, pid, { eof: true });
          },
          id: pid,
          async kill(signal?: string) {
            await signalOrIgnore(ctx, pid, signal);
          },
          pid: Promise.resolve(pid),
          [Symbol.asyncIterator]: () => queue.iterator(),
          async writeStdin(data: Uint8Array) {
            await client(ctx).commandInput(id, pid, {
              data: new TextDecoder().decode(data),
            });
          },
        };
      };

      /** Signal a command; one that already ended (`409`) is fine. */
      const signalOrIgnore = async (
        ctx: CallContext,
        pid: string,
        signal: string | undefined
      ): Promise<void> => {
        try {
          await client(ctx).signalCommand(id, pid, toSignal(signal));
        } catch (error) {
          if (!isStatus(error, 409)) {
            throw error;
          }
        }
      };

      const token = (): string | undefined => raw.created.trafficAccessToken;

      const previewOf = (p: StynePort): Preview => {
        if (!p.url) {
          throw fail(
            "Provider",
            `Styne answered no URL for port ${p.port} (this deployment serves no sandbox domain)`
          );
        }
        const t = token();
        return {
          auth: p.public
            ? { type: "public" }
            : t
              ? { headers: { [TRAFFIC_TOKEN_HEADER]: t }, type: "header" }
              : { type: "public" },
          port: p.port,
          url: p.url,
        };
      };

      const handle: DriverHandle<StyneRaw> = {
        connectProcess(processId, ctx) {
          return process(ctx, processId);
        },
        async deleteSnapshot(ref, ctx) {
          await client(ctx).deleteSnapshot(ref);
        },
        async destroy(ctx) {
          try {
            await client(ctx).killSandbox(id);
          } catch (error) {
            if (!isStatus(error, 404, 410)) {
              throw error;
            }
          }
        },
        async download(path, ctx) {
          const res = await client(ctx).readFile(id, path);
          if (!res.body) {
            return new Response(new Uint8Array()).body!;
          }
          return res.body;
        },
        exec(cmd, o, ctx): DriverExec {
          const queue = new AsyncQueue<OutputEvent>();
          let setPid: (pid: string) => void = () => {
            /* replaced below */
          };
          let pidSet = false;
          const pid = new Promise<string>((resolve) => {
            setPid = (p) => {
              if (!pidSet) {
                pidSet = true;
                resolve(p);
              }
            };
          });
          void (async () => {
            try {
              const res = await client(ctx).exec(
                id,
                startLine(cmd, o),
                o.signal
              );
              const r = await pumpFrames(res, queue, decoders(), setPid);
              if (!r.done) {
                throw new SandboxError(
                  "Provider",
                  "the exec stream ended without an exit",
                  { provider: P }
                );
              }
              queue.close();
            } catch (error) {
              queue.fail(wrap(error));
            } finally {
              setPid("");
            }
          })();
          return {
            async kill(signal?: string) {
              const p = await pid;
              if (p) {
                await signalOrIgnore(ctx, p, signal);
              }
            },
            pid,
            [Symbol.asyncIterator]: () => queue.iterator(),
          };
        },
        async exposePort(port, eo, ctx) {
          if (eo.private && !token()) {
            throw fail(
              "Validation",
              `no traffic token for sandbox ${id}, so port ${port} can't be private; reconnect with client.connect(id)`
            );
          }
          return previewOf(await client(ctx).exposePort(id, port, !eo.private));
        },
        async fork(count, ctx) {
          const entries = await client(ctx).fork(id, { count });
          const ok = entries.flatMap((e) => (e.sandbox ? [e.sandbox] : []));
          const failed = entries.find((e) => !e.sandbox);
          if (failed || ok.length !== count) {
            await Promise.allSettled(
              ok.map((c) => client(ctx).killSandbox(c.sandboxID))
            );
            throw new SandboxError(
              "Provider",
              `fork of ${id}: ${failed?.error?.message ?? `${ok.length} of ${count} children started`}`,
              { provider: P, status: failed?.error?.code }
            );
          }
          return ok.map(makeHandle);
        },
        async getInfo(ctx) {
          try {
            return toInfo(await client(ctx).getSandbox(id));
          } catch (error) {
            if (isStatus(error, 410)) {
              return {
                id,
                metadata: {},
                provider: P,
                raw: error,
                state: "destroyed",
              };
            }
            throw error;
          }
        },
        async getMetrics(ctx): Promise<SandboxMetrics> {
          const series = await client(ctx).metrics(id);
          const m = series.at(-1);
          if (!m) {
            return { raw: series, timestamp: new Date() };
          }
          const mb = (v: number | undefined) =>
            v === undefined ? undefined : v / MIB;
          return {
            cpuPercent: m.cpuUsedPct,
            diskTotalMB: mb(m.diskTotal),
            diskUsedMB: mb(m.diskUsed),
            memoryTotalMB: mb(m.memTotal),
            memoryUsedMB: mb(m.memUsed),
            raw: m,
            timestamp: new Date(m.timestamp),
          };
        },
        id,
        async killProcess(processId, signal, ctx) {
          await client(ctx)
            .signalCommand(id, processId, toSignal(signal))
            .catch((error: unknown) => {
              if (isStatus(error, 409)) {
                throw fail("NotFound", `process ${processId} already ended`);
              }
              throw error;
            });
        },
        async listPorts(ctx) {
          const ports = await client(ctx).listPorts(id);
          return ports.filter((p) => p.url).map(previewOf);
        },
        async pause(ctx) {
          try {
            await client(ctx).pauseSandbox(id, opts.pauseTier);
          } catch (error) {
            if (
              !(
                error instanceof StyneApiError &&
                error.code === "already_paused"
              )
            ) {
              throw error;
            }
          }
        },
        async proxyFetch(port, path, init, ctx) {
          let domain = raw.created.domain;
          if (!domain) {
            const s = await client(ctx).getSandbox(id);
            domain = s.domain;
            remember(s);
          }
          if (!domain) {
            throw fail("Provider", `Styne returned no port domain for ${id}`);
          }
          const url = new URL(path ?? "/", `https://${port}-${id}.${domain}`);
          const headers = new Headers(init?.headers);
          const t = token();
          if (t) {
            headers.set(TRAFFIC_TOKEN_HEADER, t);
          }
          return (opts.fetch ?? ctx.fetch)(url.toString(), {
            ...init,
            headers,
          });
        },
        raw,
        async readFile(path, ctx) {
          const res = await client(ctx).readFile(id, path);
          return new Uint8Array(await res.arrayBuffer());
        },
        async remove(path, _recursive, ctx) {
          try {
            await client(ctx).deleteFile(id, path);
          } catch (error) {
            if (!isStatus(error, 404)) {
              throw error;
            }
          }
        },
        async restoreSnapshot(ref, ctx) {
          await client(ctx).rewind(id, ref);
        },
        async resume(ctx) {
          try {
            remember(await client(ctx).resumeSandbox(id));
          } catch (error) {
            if (
              !(
                error instanceof StyneApiError &&
                error.code === "already_running"
              )
            ) {
              throw error;
            }
          }
        },
        async setEgressPolicy(policy, ctx) {
          await client(ctx).setNetwork(id, toNetworkRules(policy));
        },
        async setTimeout(ttlMs, ctx) {
          const s = seconds(ttlMs);
          if (s > MAX_TIMEOUT_S) {
            throw fail(
              "Validation",
              `Styne sandboxes live at most ${MAX_TIMEOUT_S} s`
            );
          }
          await client(ctx).setTimeout(id, s);
        },
        async snapshot(o: SnapshotOptions, ctx): Promise<SnapshotRef> {
          // Styne snapshots always hold memory and disk; "filesystem" gets both.
          const s = await client(ctx).saveSnapshot(id, o.name);
          const name = s.name ?? s.names?.[0] ?? s.snapshotID;
          const created = s.created ? new Date(s.created) : new Date();
          return {
            createdAt: Number.isNaN(created.getTime()) ? new Date() : created,
            id: name,
            includesMemory: true,
            name,
            provider: P,
            raw: s,
          };
        },
        async spawn(cmd, o, ctx) {
          const started = await client(ctx).startDetached(id, {
            ...startLine(cmd, o),
            stdin: true,
          });
          return process(ctx, String(started.pid));
        },
        async unexposePort(port, ctx) {
          await client(ctx).hidePort(id, port);
        },
        async upload(path, data, ctx) {
          await client(ctx).writeFile(id, path, await toBytes(data));
        },
        async writeFile(path, data, ctx) {
          await client(ctx).writeFile(id, path, data);
        },
      };
      return handle;
    };

    // ---- templates -----------------------------------------------------------

    /** Built refs by cache key (ids are self-describing, so this is a cache). */
    const memo = new Map<string, TemplateRef>();

    const templateRef = (
      id: string,
      extra: Partial<TemplateRef> = {}
    ): TemplateRef => ({
      id,
      provider: P,
      raw: decodeTemplate(id),
      ...extra,
    });

    const templates: DriverTemplates = {
      build(spec, bopts) {
        const { source } = spec;
        if (spec.workdir || spec.user) {
          throw fail(
            "Validation",
            "Styne takes WORKDIR and USER from the image; set them there, or pass cwd/user per command"
          );
        }
        if (spec.resources) {
          throw fail(
            "Validation",
            "a Styne sandbox from an image or snapshot keeps that source's size; drop template resources"
          );
        }
        let src: StyneTemplateSource;
        if ("image" in source && source.image !== undefined) {
          if (source.registryAuth) {
            throw fail(
              "Validation",
              "Styne serves public images only (Docker Hub, ghcr.io, quay.io)"
            );
          }
          src = { image: source.image };
        } else if ("snapshot" in source && source.snapshot !== undefined) {
          src = { snapshot: source.snapshot };
        } else {
          throw new SandboxError(
            "NotSupported",
            "Styne builds no Dockerfiles; push the image to a public registry and pass { image }",
            { provider: P, retryable: false }
          );
        }
        const id = encodeTemplate({
          ...src,
          env:
            spec.env && Object.keys(spec.env).length > 0 ? spec.env : undefined,
          readyCmd: spec.readyCmd,
          startCmd: spec.startCmd,
        });
        const ref = templateRef(id, {
          cacheKey: spec.cacheKey,
          createdAt: new Date(),
          name: spec.name,
        });
        memo.set(spec.cacheKey, ref);
        // Styne prepares the image on the first create from it.
        bopts.onEvent({ status: "ready", type: "status" });
        return ref;
      },
      delete(id) {
        for (const [k, v] of memo) {
          if (v.id === id || v.name === id) {
            memo.delete(k);
          }
        }
      },
      async *list() {
        yield* memo.values();
      },
      lookup(idOrKey) {
        const hit =
          memo.get(idOrKey) ??
          [...memo.values()].find(
            (t) => t.id === idOrKey || t.name === idOrKey
          );
        if (hit) {
          return hit;
        }
        if (idOrKey.startsWith(TPL_PREFIX) || /[:/@]/.test(idOrKey)) {
          return templateRef(idOrKey);
        }
        return undefined;
      },
    };

    // ---- volumes -------------------------------------------------------------

    const toVolume = (v: StyneVolume): VolumeInfo => {
      const created = v.createdAt ? new Date(v.createdAt) : undefined;
      return {
        ...(created && !Number.isNaN(created.getTime())
          ? { createdAt: created }
          : {}),
        id: v.volumeID,
        name: v.name,
        raw: v,
        ...(v.region ? { region: v.region } : {}),
        ...(v.sizeMB === undefined ? {} : { sizeMB: v.sizeMB }),
      };
    };

    const volumes: DriverVolumes = {
      async create(spec, ctx) {
        return toVolume(
          await client(ctx).createVolume({
            name: spec.name,
            ...(spec.sizeMB === undefined ? {} : { sizeMB: spec.sizeMB }),
            ...((spec.region ?? region())
              ? { region: spec.region ?? region() }
              : {}),
          })
        );
      },
      async delete(idOrName, ctx) {
        await client(ctx).deleteVolume(idOrName);
      },
      async get(idOrName, ctx) {
        try {
          return toVolume(await client(ctx).getVolume(idOrName));
        } catch (error) {
          if (isStatus(error, 404)) {
            return undefined;
          }
          throw error;
        }
      },
      async *list(ctx) {
        for (const v of await client(ctx).listVolumes()) {
          yield toVolume(v);
        }
      },
    };

    // ---- provider ------------------------------------------------------------

    const STATES = new Set<SandboxState>(["running", "paused"]);

    const provider: SandboxProvider<StyneCaps, StyneRaw> = {
      capabilities: STYNE_CAPS,
      async connect(id, ctx) {
        // `connect` answers like a create (traffic token included) and
        // resumes a paused sandbox.
        return makeHandle(await client(ctx).connectSandbox(id));
      },
      async create(spec, ctx) {
        if (spec.template && spec.fromSnapshot) {
          throw fail("Validation", "pass either template or fromSnapshot");
        }
        const tplId = spec.template ?? opts.template;
        const src: StyneTemplateSource = spec.fromSnapshot
          ? { snapshot: spec.fromSnapshot }
          : tplId
            ? decodeTemplate(tplId)
            : {};
        const body = createBody(spec, src);
        const idem = ctx.idempotencyKey
          ? (await sha256Hex(ctx.idempotencyKey)).slice(0, 32)
          : undefined;
        if (idem) {
          body.metadata = { ...body.metadata, [IDEM_KEY]: idem };
          if (ctx.attempt > 1) {
            const hit = await adopt(ctx, idem);
            if (hit) {
              return hit;
            }
          }
        }
        let created: StyneCreated;
        const waitUntil = Date.now() + IDEM_WAIT_MS;
        for (;;) {
          try {
            created = await postCreate(
              ctx,
              body,
              idem ? `sbox-${idem}` : undefined
            );
            break;
          } catch (error) {
            // A `409` here means an earlier attempt with this key is still
            // running server-side: wait for it and adopt what it made, rather
            // than failing and leaving that sandbox orphaned.
            if (!(idem && isKeyInFlight(error) && Date.now() < waitUntil)) {
              throw error;
            }
            await sleep((error.retryAfter ?? 2) * 1000, ctx.signal);
            const hit = await adopt(ctx, idem);
            if (hit) {
              return hit;
            }
          }
        }
        const handle = makeHandle(created);
        try {
          if (src.startCmd) {
            await client(ctx).startDetached(created.sandboxID, {
              args: ["-c", src.startCmd],
              cmd: "/bin/sh",
            });
          }
          if (src.readyCmd) {
            await waitReady(handle, src.readyCmd, ctx);
          }
        } catch (error) {
          await Promise.resolve(handle.destroy(ctx)).catch(() => {
            /* best effort */
          });
          throw error;
        }
        return handle;
      },
      flags: STYNE_FLAGS,
      async *list(filter: ListFilter | undefined, ctx) {
        if (filter?.state !== undefined && !STATES.has(filter.state)) {
          return; // Styne lists running and paused sandboxes only
        }
        const limit = filter?.limit;
        if (limit !== undefined && limit <= 0) {
          return;
        }
        const md = filter?.metadata;
        const all = await client(ctx).listSandboxes({
          ...(md && Object.keys(md).length > 0
            ? { metadata: encodeMetadataFilter(md) }
            : {}),
          state: filter?.state ?? "running,paused",
        });
        let n = 0;
        for (const s of all) {
          const info = toInfo(s);
          if (
            md &&
            Object.entries(md).some(([k, v]) => info.metadata[k] !== v)
          ) {
            continue;
          }
          if (filter?.state && info.state !== filter.state) {
            continue;
          }
          yield info;
          n++;
          if (limit !== undefined && n >= limit) {
            return;
          }
        }
      },
      mapError: mapStyneError,
      name: P,
      templates,
      async verify(ctx) {
        await client(ctx).listSandboxes({ limit: 1 });
        return undefined;
      },
      volumes,
    };

    /** The running or paused sandbox tagged with `idem`, connected. */
    async function adopt(
      ctx: CallContext,
      idem: string
    ): Promise<DriverHandle<StyneRaw> | undefined> {
      const [hit] = await client(ctx).listSandboxes({
        limit: 1,
        metadata: encodeMetadataFilter({ [IDEM_KEY]: idem }),
        state: "running,paused",
      });
      if (hit?.metadata?.[IDEM_KEY] !== idem) {
        return undefined;
      }
      return makeHandle(await client(ctx).connectSandbox(hit.sandboxID));
    }

    /** Poll `readyCmd` until it exits 0 (60 s). */
    async function waitReady(
      handle: DriverHandle<StyneRaw>,
      readyCmd: string,
      ctx: CallContext
    ): Promise<void> {
      const deadline = Date.now() + 60_000;
      for (;;) {
        let code = -1;
        for await (const ev of handle.exec(readyCmd, {}, ctx)) {
          if (ev.type === "exit") {
            code = ev.exitCode;
          }
        }
        if (code === 0) {
          return;
        }
        if (Date.now() > deadline) {
          throw new SandboxError(
            "Timeout",
            `template readyCmd did not exit 0 within 60 s`,
            { provider: P }
          );
        }
        await sleep(1000, ctx.signal);
      }
    }

    return provider;
  }
);

/** Styne sandboxes (`sbox-sdk/styne`). */
export const styne = factory;
