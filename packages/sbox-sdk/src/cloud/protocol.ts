/**
 * The sbox gateway wire protocol, v1. Shared by the `cloud()` client adapter
 * and `createGatewayHandler()` so the two can never drift.
 *
 * Transport: HTTPS + JSON; streams are NDJSON (one JSON object per line).
 * Auth: `Authorization: Bearer <api key>`.
 * Every request carries `sbox-requires: cap1,cap2` (may be empty) so a
 * stateless gateway rebuilds the SAME router — and therefore the same
 * capability map — on every call.
 *
 *   POST   /v1/session                          -> SessionInfo
 *   POST   /v1/sandboxes                {spec}   -> { info, methods }
 *   GET    /v1/sandboxes?filter=<json>          -> { items: info[] }
 *   GET    /v1/sandboxes/:id                    -> { info, methods }
 *   DELETE /v1/sandboxes/:id                    -> 204
 *   POST   /v1/sandboxes/:id/exec       {cmd, opts}   -> NDJSON StreamFrame
 *   POST   /v1/sandboxes/:id/processes  {cmd, opts}   -> NDJSON StreamFrame
 *   GET    /v1/sandboxes/:id/processes/:pid           -> NDJSON StreamFrame
 *   GET    /v1/sandboxes/:id/files?path=...           -> bytes
 *   PUT    /v1/sandboxes/:id/files?path=...  (bytes)  -> 204
 *   POST   /v1/sandboxes/:id/rpc        {method, args} -> { result }
 *   POST   /v1/plan                     {spec}   -> RoutePlan  (optional)
 *
 * `/plan` is a dry run of create: the order the gateway's router would try
 * routes in, and why. It was added within v1, so older gateways do not set
 * `SessionInfo.plan`, and the client then reports `NotSupported` without
 * calling it; a gateway whose provider is not a router leaves it unset too
 * (and answers `NotSupported` itself if called).
 *
 * `methods` lists the RPC methods the routed sandbox actually implements, so
 * the client can omit uncapped ones (listDir, mkdir, ...) and let the core use
 * its exec fallbacks. `fork` results inherit the parent's `methods`.
 *
 * Errors: non-2xx with `{ error: WireError }`, or an `{type:"error"}` frame
 * mid-stream. A `Retry-After` header (seconds or HTTP date) on an error
 * response becomes `SandboxError.retryAfterMs`. Previews are returned as
 * provider URLs and are NOT proxied.
 */
import type {
  CapabilityFlags,
  CapabilityMap,
  CapabilityName,
} from "../internal/capabilities.js";
import { SandboxError, parseRetryAfter } from "../internal/errors.js";
import type { SandboxErrorCode } from "../internal/errors.js";
import type {
  DriverHandle,
  ExecOptions,
  OutputEvent,
  ResolvedSandboxSpec,
  SandboxInfo,
} from "../internal/types.js";

export const PROTOCOL_VERSION = 1;
export const REQUIRES_HEADER = "sbox-requires";
export const IDEMPOTENCY_HEADER = "idempotency-key";
/**
 * Your own end-customer id, sent with every request when `cloud({ customerId })`
 * is set. Gateways can tag sandboxes with it for per-customer cost reports.
 */
export const CUSTOMER_HEADER = "sbox-customer";

/**
 * Normalise a customer id for the wire: trimmed, 1-128 printable ASCII.
 * Returns undefined for undefined/null input; throws `Validation` otherwise.
 */
export function parseCustomerId(
  raw: string | null | undefined
): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const id = raw.trim();
  if (!/^[ -~]{1,128}$/.test(id)) {
    throw new SandboxError(
      "Validation",
      "customer id must be 1-128 printable ASCII characters"
    );
  }
  return id;
}

/**
 * Capabilities the v1 protocol does not carry. The gateway reports them as
 * unsupported whatever the routed provider can do.
 */
export const WIRE_UNSUPPORTED: ReadonlySet<CapabilityName> = new Set([
  "codeInterpreter",
  "filesWatch",
  "proxiedFetch",
  "pty",
  "statefulKernel",
  "stdin",
  "templateBuild",
  "volumes",
]);

/**
 * Handle methods reachable through `/rpc`, and the capability each needs
 * (`null` = always available).
 */
export const RPC_METHODS = {
  createSsh: "ssh",
  deleteSnapshot: "snapshot",
  exposePort: "exposePort",
  fork: "fork",
  getInfo: null,
  getMetrics: "metrics",
  killProcess: "killProcess",
  listDir: null,
  listPorts: "exposePort",
  listProcesses: "background",
  listSnapshots: "snapshot",
  mkdir: null,
  pause: "pause",
  remove: null,
  rename: null,
  restoreSnapshot: "snapshot",
  resume: null,
  setEgressPolicy: "egressControl",
  setTimeout: "setTimeout",
  snapshot: "snapshot",
  stat: null,
  stop: "stop",
  unexposePort: "exposePort",
} as const satisfies Partial<Record<keyof DriverHandle, CapabilityName | null>>;

export type RpcMethod = keyof typeof RPC_METHODS;

/** A sandbox as returned by create/connect. */
export interface SandboxEnvelope {
  info: SandboxInfo;
  /** RPC methods the sandbox implements. Absent: assume all capped ones. */
  methods?: RpcMethod[];
}

export interface SessionInfo {
  protocol: number;
  capabilities: CapabilityMap;
  flags: CapabilityFlags;
  /** Route names the account can use (informational). */
  routes?: string[];
  /**
   * True when `POST /v1/plan` is served for this account (the gateway's
   * provider has `plan()`). Absent on gateways that predate it, so the client
   * can tell "no such endpoint" from a real `NotFound` without matching on an
   * error message, which a gateway's `redact` hook may rewrite.
   */
  plan?: boolean;
}

export interface ExecRequest {
  cmd: string;
  opts: Pick<ExecOptions, "cwd" | "env" | "timeoutMs" | "user">;
}

/** Body of `POST /v1/plan`. The response is a `RoutePlan` (`sbox-sdk/router`). */
export interface PlanRequest {
  spec: ResolvedSandboxSpec;
}

export interface RpcRequest {
  method: RpcMethod;
  args: unknown[];
}

export interface WireError {
  code: SandboxErrorCode;
  message: string;
  provider?: string;
  status?: number;
  retryable?: boolean;
  /**
   * Finer-grained cause within `code`. The hosted gateway sends "budget" (a
   * spend cap refused the create) and "rate_limit" with `QuotaExceeded`.
   * Clients must accept values they do not know.
   */
  reason?: string;
}

/** `Retry-After` header name, set on error responses that carry a wait. */
export const RETRY_AFTER_HEADER = "retry-after";

export type StreamFrame =
  | { type: "start"; pid: string; id?: string }
  | OutputEvent
  | { type: "error"; error: WireError };

/** Map the effective capability map onto what the wire can carry. */
export function wireCapabilities(caps: CapabilityMap): CapabilityMap {
  const out = { ...caps };
  for (const name of WIRE_UNSUPPORTED) {
    out[name] = "unsupported";
  }
  return out;
}

export function wireFlags(flags: CapabilityFlags): CapabilityFlags {
  // ExecRequest carries no stdin: the client core must pipe it in itself.
  return { ...flags, stdinNative: false, templateSources: [] };
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

/** Date-typed fields of the objects the protocol returns. */
const DATE_KEYS = new Set(["createdAt", "expiresAt", "mtime", "timestamp"]);

/** Caller-controlled string maps: their values are never revived. */
const USER_MAPS = new Set(["env", "headers", "metadata"]);

/** JSON.stringify (Dates become ISO strings). */
export function encode(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Drop the provider-native `raw` payload from a response object (or each item
 * of an array of them). Only the top level is touched, so caller data such as
 * `metadata.raw` survives.
 */
export function stripRaw<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v: unknown) => stripRaw(v)) as T;
  }
  if (value && typeof value === "object" && Object.hasOwn(value, "raw")) {
    const { raw: _raw, ...rest } = value as Record<string, unknown>;
    return rest as T;
  }
  return value;
}

/**
 * JSON.parse that revives the protocol's declared date fields. Values inside
 * caller-controlled maps (`metadata`, `env`, ...) stay strings even when their
 * key looks like a date field.
 */
export function decode<T>(text: string): T {
  const original = new WeakMap<Date, string>();
  return JSON.parse(text, (key, v: unknown) => {
    if (DATE_KEYS.has(key) && typeof v === "string") {
      const d = new Date(v);
      original.set(d, v);
      return d;
    }
    if (USER_MAPS.has(key) && v && typeof v === "object") {
      const map = v as Record<string, unknown>;
      for (const [k, x] of Object.entries(map)) {
        if (x instanceof Date && original.has(x)) {
          map[k] = original.get(x);
        }
      }
    }
    return v;
  }) as T;
}

const PREFIX = /^\[sbox\](?: \[[^\]]*\])? /;

export function toWireError(err: unknown): WireError {
  const e = SandboxError.wrap(err);
  return {
    code: e.code,
    message: e.message.replace(PREFIX, ""),
    provider: e.provider,
    reason: e.reason,
    retryable: e.retryable,
    status: e.status,
  };
}

/**
 * Rebuild a `SandboxError` from the wire. Unknown fields are ignored and
 * missing ones stay undefined, so older and newer gateways both decode.
 * `retryAfter` is the response's `Retry-After` header, when there is one.
 */
export function fromWireError(
  w: WireError,
  retryAfter?: string | null
): SandboxError {
  return new SandboxError(w.code, w.message, {
    provider: w.provider,
    reason: typeof w.reason === "string" ? w.reason : undefined,
    retryAfterMs: parseRetryAfter(retryAfter),
    retryable: typeof w.retryable === "boolean" ? w.retryable : undefined,
    status: typeof w.status === "number" ? w.status : undefined,
  });
}

/** HTTP status for an error code (the client relies on the body, not this). */
export function statusFor(code: SandboxErrorCode): number {
  switch (code) {
    case "NotFound":
    case "ProviderNotFound": {
      return 404;
    }
    case "Unauthorized": {
      return 401;
    }
    case "QuotaExceeded": {
      return 429;
    }
    case "Validation": {
      return 400;
    }
    case "NotSupported": {
      return 501;
    }
    case "Conflict": {
      return 409;
    }
    case "Timeout": {
      return 504;
    }
    default: {
      return 502;
    }
  }
}

/**
 * Parse an NDJSON byte stream into objects. Aborting `signal` cancels the
 * underlying stream.
 * @yields {T} one decoded object per non-empty line
 */
export async function* readNdjson<T>(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncGenerator<T> {
  const reader = body.getReader();
  // Cancelling the reader propagates to the server's stream (its `cancel()`),
  // which is how a client-side kill reaches the gateway.
  const onAbort = (): void => {
    reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          yield decode<T>(line);
        }
        nl = buf.indexOf("\n");
      }
    }
    const rest = (buf + dec.decode()).trim();
    if (rest) {
      yield decode<T>(rest);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
