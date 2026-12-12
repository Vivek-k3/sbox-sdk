import type { DirectoryBackupRecord } from "@cloudflare/sandbox";

import {
  base64ToBytes,
  bytesToBase64,
  NotSupportedError,
  SandboxError,
} from "../adapter/index.js";
import type { EgressPolicy, Preview, SandboxState } from "../adapter/index.js";

export const PROVIDER = "cloudflare";
export const DEFAULT_SNAPSHOT_DIR = "/workspace";
export const MAX_INACTIVITY_TIMEOUT_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_PREVIEW_PREFIX = "/__sbox/preview/";

export type ContainerInstance =
  | "lite"
  | "basic"
  | "standard-1"
  | "standard-2"
  | "standard-3"
  | "standard-4"
  | {
      vcpu: number;
      memoryMib: number;
      diskMb: number;
    };

export interface ContainerStateSnapshot {
  running: boolean;
  status: "running" | "stopped" | "error" | "unknown";
  exitCode?: number;
  image?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, string>;
}

export interface StoredInjectRule {
  domains: string[];
  headers: Record<string, { value?: string; secretName?: string }>;
}

export interface StoredOutboundRule {
  allowedHosts?: string[];
  deniedHosts?: string[];
  enableInternet: boolean;
  inject?: StoredInjectRule[];
}

export interface SandboxStartConfig {
  image?: string;
  template?: string;
  instance?: ContainerInstance;
  enableInternet?: boolean;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  metadata?: Record<string, string>;
  inactivityTimeoutMs?: number;
  containerSnapshotId?: string;
  egress?: StoredOutboundRule;
  backupStorage?: { binding: string; prefix?: string };
}

export interface ExposedPortRecord {
  port: number;
  token?: string;
  private: boolean;
}

export interface ProcessListRecord {
  id: string;
  cmd: string;
  pid: number;
}

export type ExecStreamEvent =
  | { t: "o"; d: string }
  | { t: "e"; d: string }
  | { t: "x"; c: number }
  | { t: "to"; ms: number }
  | { t: "err"; m: string };

export type SnapshotCreatePayload =
  | {
      kind: "container";
      snapshot: { id: string; size: number; name?: string };
    }
  | {
      kind: "backup";
      record: DirectoryBackupRecord;
    };

export type SnapshotRestorePayload =
  | { kind: "container"; id: string }
  | { kind: "backup"; record: DirectoryBackupRecord };

export interface FileStatPayload {
  type: "file" | "dir" | "symlink";
  size: number;
  mtimeMs: number;
}

export interface DirEntryPayload {
  name: string;
  type: "file" | "dir" | "symlink";
}

export interface SandboxStub1 {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  startSandbox(config: SandboxStartConfig): Promise<ContainerStateSnapshot>;
  getSandboxState(): Promise<ContainerStateSnapshot>;
  stopSandbox(): Promise<void>;
  resumeSandbox(): Promise<void>;
  destroySandbox(): Promise<void>;
  setSandboxTimeout(ms: number): Promise<void>;
  setSandboxEgress(rules: StoredOutboundRule): Promise<void>;

  startCommand(
    cmd: string,
    opts: {
      cwd?: string;
      env?: Record<string, string>;
      user?: string;
      timeoutMs?: number;
      stdin?: Uint8Array;
      openStdin?: boolean;
    }
  ): Promise<{ id: string; pid: number; stream: ReadableStream<Uint8Array> }>;
  connectCommand(
    id: string
  ): Promise<{ id: string; pid: number; stream: ReadableStream<Uint8Array> }>;
  killCommand(id: string, signal?: string): Promise<void>;
  listCommands(): Promise<ProcessListRecord[]>;
  writeCommandStdin(id: string, data: Uint8Array): Promise<void>;
  closeCommandStdin(id: string): Promise<void>;

  readFile(path: string): Promise<Uint8Array>;
  downloadFile(path: string): Promise<ReadableStream<Uint8Array>>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  uploadFile(path: string, data: ReadableStream<Uint8Array>): Promise<void>;
  listDir(path: string): Promise<DirEntryPayload[]>;
  mkdir(path: string, recursive: boolean): Promise<void>;
  remove(path: string, recursive: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  stat(path: string): Promise<FileStatPayload>;

  exposePort(port: number, isPrivate: boolean): Promise<ExposedPortRecord>;
  unexposePort(port: number): Promise<void>;
  listPorts(): Promise<ExposedPortRecord[]>;
  validatePortToken(port: number, token?: string): Promise<boolean>;

  createSnapshot(opts: {
    name?: string;
    dir?: string;
    backupStorage?: { binding: string; prefix?: string };
  }): Promise<SnapshotCreatePayload>;
  restoreSnapshot(payload: SnapshotRestorePayload): Promise<void>;
  deleteSnapshot(record: DirectoryBackupRecord): Promise<void>;
}

export function cfErr(
  code: ConstructorParameters<typeof SandboxError>[0],
  message: string,
  cause?: unknown
): SandboxError {
  return new SandboxError(code, message, { cause, provider: PROVIDER });
}

export function prop<T>(e: unknown, key: string, type: string): T | undefined {
  if (e && typeof e === "object" && key in e) {
    const v = (e as Record<string, unknown>)[key];
    return typeof v === type ? (v as T) : undefined;
  }
  return undefined;
}

/** Map 1.0 `ContainerStateSnapshot` or 0.12 `ContainerStatus` onto `SandboxState`. */
export function mapCloudflareState(
  state:
    | ContainerStateSnapshot
    | { status?: string; exitCode?: number }
    | undefined
): SandboxState {
  if (!state) {
    return "unknown";
  }
  if ("running" in state && typeof state.running === "boolean") {
    if (state.running) {
      return "running";
    }
    if (state.status === "error") {
      return "error";
    }
    if (state.status === "stopped") {
      return "stopped";
    }
    return "unknown";
  }
  switch (state.status) {
    case "running":
    case "healthy": {
      return "running";
    }
    case "stopping":
    case "stopped": {
      return "stopped";
    }
    case "stopped_with_code": {
      return state.exitCode ? "error" : "stopped";
    }
    default: {
      return "unknown";
    }
  }
}

const NOT_FOUND_CODES = new Set([
  "ENOENT",
  "FILE_NOT_FOUND",
  "PROCESS_NOT_FOUND",
  "TUNNEL_NOT_FOUND",
  "BACKUP_NOT_FOUND",
  "BACKUP_EXPIRED",
  "CONTEXT_NOT_FOUND",
  "WATCH_NOT_FOUND",
  "GIT_REPOSITORY_NOT_FOUND",
  "GIT_BRANCH_NOT_FOUND",
]);
const CONFLICT_CODES = new Set([
  "EEXIST",
  "ENOTEMPTY",
  "EBUSY",
  "S3_MOUNT_CONFLICT",
  "S3_MOUNT_BUSY",
  "FILE_EXISTS",
  "SESSION_ALREADY_EXISTS",
  "PORT_ALREADY_EXPOSED",
  "PORT_IN_USE",
  "TUNNEL_ALREADY_RUNNING",
  "TUNNEL_RUN_CONFLICT",
  "RESOURCE_BUSY",
]);
const UNAUTHORIZED_CODES = new Set([
  "EACCES",
  "EPERM",
  "PERMISSION_DENIED",
  "COMMAND_PERMISSION_DENIED",
  "PROCESS_PERMISSION_DENIED",
  "GIT_AUTH_FAILED",
  "MISSING_CREDENTIALS",
]);
const VALIDATION_CODES = new Set([
  "EINVAL",
  "EISDIR",
  "ENOTDIR",
  "EXDEV",
  "ENAMETOOLONG",
  "VALIDATION_FAILED",
  "INVALID_COMMAND",
  "INVALID_PORT",
  "INVALID_PORT_NUMBER",
  "INVALID_BACKUP_CONFIG",
  "INVALID_MOUNT_CONFIG",
  "INVALID_GIT_URL",
]);

/**
 * Normalize `@cloudflare/sandbox` (1.0 and 0.12) and Container errors.
 * Errors crossing the Durable Object RPC boundary can lose their class, so
 * this inspects `code` / `httpStatus` and falls back to message matching.
 */
export function mapCloudflareError(e: unknown): SandboxError | undefined {
  if (e instanceof SandboxError) {
    return e;
  }
  const msg = e instanceof Error ? e.message : String(e);
  const status = prop<number>(e, "httpStatus", "number");
  const code = prop<string>(e, "code", "string");
  const init = (retryable?: boolean) => ({
    cause: e,
    provider: PROVIDER,
    retryable,
    status,
  });
  if (code && NOT_FOUND_CODES.has(code)) {
    return new SandboxError("NotFound", msg, init());
  }
  if (code && CONFLICT_CODES.has(code)) {
    return new SandboxError("Conflict", msg, init());
  }
  if (code && UNAUTHORIZED_CODES.has(code)) {
    return new SandboxError("Unauthorized", msg, init());
  }
  if (code && VALIDATION_CODES.has(code)) {
    return new SandboxError("Validation", msg, init());
  }
  if (code === "ENOSPC") {
    return new SandboxError("QuotaExceeded", msg, init(false));
  }
  if (code === "ETIMEDOUT" || code === "PROCESS_READY_TIMEOUT") {
    return new SandboxError("Timeout", msg, init());
  }
  if (
    code === "BACKUP_TRANSFER" ||
    code === "CONTAINER_UNAVAILABLE" ||
    code === "RPC_TRANSPORT_ERROR" ||
    code === "OPERATION_INTERRUPTED"
  ) {
    return new SandboxError("Provider", msg, init(true));
  }
  if (
    code === "BACKUP_INTEGRITY" ||
    code === "SANDBOX_PROTOCOL_ERROR" ||
    code === "S3_MOUNT_FAILED" ||
    code === "S3_MOUNT_INCOMPATIBLE"
  ) {
    return new SandboxError("Provider", msg, init(false));
  }
  if (status === 401 || status === 403) {
    return new SandboxError("Unauthorized", msg, init());
  }
  if (status === 404) {
    return new SandboxError("NotFound", msg, init());
  }
  if (status === 409) {
    return new SandboxError("Conflict", msg, init());
  }
  if (status === 429) {
    return new SandboxError("QuotaExceeded", msg, init(true));
  }
  if (status === 408 || status === 504) {
    return new SandboxError("Timeout", msg, init());
  }
  if (/not ?found|no such file|ENOENT/i.test(msg)) {
    return new SandboxError("NotFound", msg, init());
  }
  if (/unauthori[sz]ed|forbidden|permission denied|EACCES|EPERM/i.test(msg)) {
    return new SandboxError("Unauthorized", msg, init());
  }
  if (/timed? ?out|ETIMEDOUT/i.test(msg)) {
    return new SandboxError("Timeout", msg, init());
  }
  return undefined;
}

export const wrapCFError = (e: unknown): SandboxError =>
  mapCloudflareError(e) ?? SandboxError.wrap(e, PROVIDER);

/** Clamp inactivity timeout to Cloudflare's 6-hour maximum (min 1 ms). */
export function clampInactivityMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 1000;
  }
  return Math.min(Math.ceil(ms), MAX_INACTIVITY_TIMEOUT_MS);
}

/** Glob-match a hostname pattern (`*` matches any character run). */
export function matchesHostPattern(pattern: string, hostname: string): boolean {
  const norm = hostname.toLowerCase().replace(/\.+$/, "");
  const pat = pattern.toLowerCase().replace(/\.+$/, "");
  const escaped = pat
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(norm);
}

/** Compile an `EgressPolicy` into serializable rules for the 1.0 `Outbound` WorkerEntrypoint. */
export function toOutboundRules(
  policy: EgressPolicy,
  secretValues: ReadonlyMap<string, string> = new Map(),
  supportsInject = true
): StoredOutboundRule {
  if (policy.cidrs?.length || policy.deny?.cidrs?.length) {
    throw cfErr(
      "Validation",
      "Cloudflare egress filters by hostname; CIDR rules are not supported"
    );
  }
  if (!supportsInject && policy.inject?.length) {
    throw new NotSupportedError(PROVIDER, "network.inject");
  }
  const inject: StoredInjectRule[] | undefined = policy.inject?.length
    ? policy.inject.map((rule) => {
        const headers: StoredInjectRule["headers"] = {};
        for (const [header, ref] of Object.entries(rule.headers)) {
          if (typeof ref === "string") {
            headers[header] = { value: ref };
          } else if (ref.value === undefined) {
            const resolved = secretValues.get(ref.name);
            headers[header] =
              resolved === undefined
                ? { secretName: ref.name }
                : { value: resolved };
          } else {
            headers[header] = { value: ref.value };
          }
        }
        return { domains: [...rule.domains], headers };
      })
    : undefined;

  const deniedHosts = policy.deny?.domains?.length
    ? [...policy.deny.domains]
    : undefined;

  if (
    policy.mode === "block-all" ||
    (policy.mode === "allow-list" && !policy.domains?.length)
  ) {
    return {
      allowedHosts: [],
      deniedHosts: ["*"],
      enableInternet: false,
      ...(inject ? { inject } : {}),
    };
  }

  if (policy.mode === "allow-list") {
    return {
      allowedHosts: [...(policy.domains ?? [])],
      ...(deniedHosts ? { deniedHosts } : {}),
      enableInternet: true,
      ...(inject ? { inject } : {}),
    };
  }

  return {
    ...(deniedHosts ? { deniedHosts } : {}),
    enableInternet: true,
    ...(inject ? { inject } : {}),
  };
}

/** Evaluate `StoredOutboundRule` for an outbound HTTP/HTTPS request. */
export function evaluateOutboundRequest(
  rules: StoredOutboundRule,
  url: URL,
  baseHeaders: Headers,
  env: Record<string, unknown> = {}
): { action: "allow"; headers: Headers } | { action: "block" } {
  const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
  const listed = (patterns: string[]) =>
    patterns.some((p) => matchesHostPattern(p, hostname));

  if (rules.deniedHosts && listed(rules.deniedHosts)) {
    return { action: "block" };
  }
  if (rules.allowedHosts !== undefined && !listed(rules.allowedHosts)) {
    return { action: "block" };
  }
  if (rules.allowedHosts === undefined && !rules.enableInternet) {
    return { action: "block" };
  }
  const headers = new Headers(baseHeaders);
  for (const rule of rules.inject ?? []) {
    if (listed(rule.domains)) {
      for (const [name, entry] of Object.entries(rule.headers)) {
        const val =
          entry.value ??
          (entry.secretName && typeof env[entry.secretName] === "string"
            ? (env[entry.secretName] as string)
            : undefined);
        if (val !== undefined) {
          headers.set(name, val);
        }
      }
    }
  }
  return { action: "allow", headers };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  const padded = s.replaceAll("-", "+").replaceAll("_", "/");
  const mod = padded.length % 4;
  return base64ToBytes(mod === 0 ? padded : padded + "=".repeat(4 - mod));
}

export function encodeV1SnapshotRef(payload: SnapshotCreatePayload): string {
  if (payload.kind === "container") {
    return `cf1:ct:${payload.snapshot.id}`;
  }
  return `cf1:bk:${toBase64Url(enc.encode(JSON.stringify(payload.record)))}`;
}

export function decodeV1SnapshotRef(ref: string): SnapshotRestorePayload {
  if (ref.startsWith("cf1:ct:")) {
    return { id: ref.slice("cf1:ct:".length), kind: "container" };
  }
  if (ref.startsWith("cf1:bk:")) {
    const raw = dec.decode(fromBase64Url(ref.slice("cf1:bk:".length)));
    return { kind: "backup", record: JSON.parse(raw) as DirectoryBackupRecord };
  }
  return { id: ref, kind: "container" };
}

/** Sanitize a sandbox id into a DNS-safe label for subdomain previews. */
export function safeDnsLabel(id: string): string {
  return (
    id
      .toLowerCase()
      .replaceAll(/[^a-z0-9-]+/g, "-")
      .replace(/^-+/, "")
      .replace(/-+$/, "")
      .slice(0, 32) || "sandbox"
  );
}

export function buildV1Preview(opts: {
  id: string;
  port: number;
  isPrivate: boolean;
  token?: string;
  previewDomain?: string;
  previewOrigin?: string;
}): Preview {
  if (opts.previewDomain) {
    const domain = opts.previewDomain.replace(/^\.+/, "");
    const label = safeDnsLabel(opts.id);
    const url =
      opts.isPrivate && opts.token
        ? `https://${opts.port}-${label}-${opts.token}.${domain}/`
        : `https://${opts.port}-${label}.${domain}/`;
    return {
      auth: opts.isPrivate ? { type: "signed-url" } : { type: "public" },
      port: opts.port,
      url,
    };
  }
  if (opts.previewOrigin) {
    const origin = opts.previewOrigin.replace(/\/+$/, "");
    const url = `${origin}${DEFAULT_PREVIEW_PREFIX}${encodeURIComponent(opts.id)}/${opts.port}/`;
    return {
      auth:
        opts.isPrivate && opts.token
          ? { param: "token", token: opts.token, type: "query" }
          : { type: "public" },
      port: opts.port,
      url,
    };
  }
  throw cfErr(
    "Validation",
    "Cloudflare 1.0 port previews require `previewOrigin` (e.g. `new URL(request.url).origin`) or `previewDomain` in `cloudflare({ ... })`, or use `sandbox.ports.fetch()` for direct Worker-to-container requests"
  );
}

/** Extract Cloudflare 1.0 `labels` (max 10 entries, 1..16-byte keys, <=64-byte values). */
export function pickContainerLabels(
  metadata: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!metadata) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(metadata)) {
    const kb = enc.encode(k).byteLength;
    const vb = enc.encode(v).byteLength;
    if (kb >= 1 && kb <= 16 && vb <= 64) {
      out[k] = v;
      count++;
      if (count >= 10) {
        break;
      }
    }
  }
  return count > 0 ? out : undefined;
}
