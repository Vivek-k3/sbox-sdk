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

/**
 * Structural copy of `@cloudflare/sandbox` 1.0's `DirectoryBackupRecord`.
 * Declared locally so the published `.d.ts` does not import a type that
 * `@cloudflare/sandbox` 0.12 does not export.
 */
export interface DirectoryBackupRecord {
  /** UUID. The R2 object key is `<prefix><id>.tar.zst`. */
  readonly id: string;
  /** Directory the backup came from, and the default restore target. */
  readonly dir: string;
  readonly size: number;
  readonly name?: string;
  /** SHA-256 of the stored object. */
  readonly sha256: string;
  readonly format: string;
}

export interface BackupStorageConfig {
  /** Name of an R2 bucket binding in the Worker `env`. */
  binding: string;
  prefix?: string;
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
  backupStorage?: BackupStorageConfig;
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
  | {
      kind: "backup";
      record: DirectoryBackupRecord;
      /** R2 binding/prefix the backup lives in (from `backupBucket` / `backupPrefix`). */
      backupStorage?: BackupStorageConfig;
    };

/** Result of `prepareFork()`: a container snapshot plus the persisted start config. */
export interface ForkPreparation {
  snapshotId: string;
  config: SandboxStartConfig;
}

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
    backupStorage?: BackupStorageConfig;
  }): Promise<SnapshotCreatePayload>;
  restoreSnapshot(payload: SnapshotRestorePayload): Promise<void>;
  deleteSnapshot(
    record: DirectoryBackupRecord,
    backupStorage?: BackupStorageConfig
  ): Promise<void>;
  /**
   * Snapshot the container and return it with the persisted start config, so a
   * fork inherits the parent's real egress/env/labels (not a caller's closure).
   */
  prepareFork(): Promise<ForkPreparation>;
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

// ---- lowercase base32 (RFC 4648 alphabet, no padding) -----------------------
// Lowercase and hyphen-free so it survives hostname case-folding and can't be
// confused with the `-` separators in preview hostnames.

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

export function toBase32(bytes: Uint8Array): string {
  // Work on a bit string: clearer than shifting, and lint-clean (no bitwise ops).
  let bitString = "";
  for (const b of bytes) {
    bitString += b.toString(2).padStart(8, "0");
  }
  let out = "";
  for (let i = 0; i < bitString.length; i += 5) {
    out += BASE32[Number.parseInt(bitString.slice(i, i + 5).padEnd(5, "0"), 2)];
  }
  return out;
}

/** Strict, canonical decode: `toBase32(fromBase32(s)) === s` or `undefined`. */
export function fromBase32(s: string): Uint8Array | undefined {
  if (!/^[a-z2-7]*$/u.test(s)) {
    return undefined;
  }
  let bitString = "";
  for (const ch of s) {
    bitString += BASE32.indexOf(ch).toString(2).padStart(5, "0");
  }
  const whole = bitString.length - (bitString.length % 8);
  // Leftover padding bits must be zero and shorter than one character.
  if (bitString.length - whole >= 5 || /1/u.test(bitString.slice(whole))) {
    return undefined;
  }
  const out = new Uint8Array(whole / 8);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(bitString.slice(i * 8, i * 8 + 8), 2);
  }
  return out;
}

// ---- snapshot refs ------------------------------------------------------------

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTAINER_SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function encodeV1SnapshotRef(payload: SnapshotCreatePayload): string {
  if (payload.kind === "container") {
    return `cf1:ct:${payload.snapshot.id}`;
  }
  return `cf1:bk:${toBase64Url(enc.encode(JSON.stringify(payload.record)))}`;
}

function badRef(why: string): SandboxError {
  return cfErr("Validation", `invalid Cloudflare snapshot ref: ${why}`);
}

/** Normalize an absolute POSIX path; `undefined` if relative or it escapes the root. */
function normalizeAbsolute(path: string): string | undefined {
  if (!path.startsWith("/") || path.includes("\0")) {
    return undefined;
  }
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      return undefined;
    }
    out.push(seg);
  }
  return `/${out.join("/")}`;
}

/**
 * Decode a snapshot ref. Backup refs carry a client-supplied record, so every
 * field is validated: a UUID `id`, a SHA-256, and a `dir` under `snapshotDir`.
 * A forged ref can therefore only name a backup of the configured directory.
 */
export function decodeV1SnapshotRef(
  ref: string,
  opts: { snapshotDir?: string } = {}
): SnapshotRestorePayload {
  if (ref.startsWith("cf1:bk:")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        dec.decode(fromBase64Url(ref.slice("cf1:bk:".length)))
      );
    } catch {
      throw badRef("backup record is not valid");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw badRef("backup record is not an object");
    }
    const r = parsed as Record<string, unknown>;
    if (typeof r.id !== "string" || !UUID_RE.test(r.id)) {
      throw badRef("backup id must be a UUID");
    }
    if (typeof r.sha256 !== "string" || !SHA256_RE.test(r.sha256)) {
      throw badRef("backup sha256 must be 64 hex characters");
    }
    if (typeof r.dir !== "string") {
      throw badRef("backup dir must be a string");
    }
    const dir = normalizeAbsolute(r.dir);
    const root = normalizeAbsolute(opts.snapshotDir ?? DEFAULT_SNAPSHOT_DIR);
    if (
      dir === undefined ||
      root === undefined ||
      !(root === "/" || dir === root || dir.startsWith(`${root}/`))
    ) {
      throw badRef(
        `backup dir must be inside the configured snapshotDir (${root ?? opts.snapshotDir})`
      );
    }
    if (typeof r.size !== "number" || !Number.isFinite(r.size) || r.size < 0) {
      throw badRef("backup size must be a non-negative number");
    }
    if (typeof r.format !== "string" || r.format.length > 64) {
      throw badRef("backup format must be a string");
    }
    if (
      r.name !== undefined &&
      (typeof r.name !== "string" || r.name.length > 256)
    ) {
      throw badRef("backup name must be a string");
    }
    return {
      kind: "backup",
      record: {
        dir,
        format: r.format,
        id: r.id,
        ...(typeof r.name === "string" ? { name: r.name } : {}),
        sha256: r.sha256,
        size: r.size,
      },
    };
  }
  const id = ref.startsWith("cf1:ct:") ? ref.slice("cf1:ct:".length) : ref;
  if (!CONTAINER_SNAPSHOT_ID_RE.test(id)) {
    throw badRef("container snapshot id has unexpected characters");
  }
  return { id, kind: "container" };
}

// ---- preview URLs ---------------------------------------------------------------

export const MAX_DNS_LABEL_LENGTH = 63;
/** 16 random bytes in lowercase base32. */
export const PREVIEW_TOKEN_LENGTH = 26;
const PREVIEW_TOKEN_RE = /^[a-z2-7]{26}$/;

export function isPreviewToken(value: string): boolean {
  return PREVIEW_TOKEN_RE.test(value);
}

/** A fresh private-preview token: 128 bits, lowercase base32 (hostname-safe). */
export function generatePreviewToken(): string {
  return toBase32(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Reversible, hostname-safe encoding of a Durable Object name. Canonical
 * lowercase UUIDs become `u` + 26 chars; anything else is `n` + base32 of the
 * UTF-8 bytes (case preserved). The alphabet has no `-`, so it never collides
 * with the separators in `<port>-<label>[-<token>]`.
 */
export function encodeSandboxLabel(id: string): string {
  if (id === "") {
    throw cfErr("Validation", "sandbox id must not be empty");
  }
  if (UUID_RE.test(id)) {
    return `u${toBase32(uuidToBytes(id))}`;
  }
  return `n${toBase32(enc.encode(id))}`;
}

export function decodeSandboxLabel(label: string): string | undefined {
  const bytes = fromBase32(label.slice(1));
  if (!bytes) {
    return undefined;
  }
  if (label[0] === "u") {
    return bytes.length === 16 ? bytesToUuid(bytes) : undefined;
  }
  if (label[0] === "n" && bytes.length > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Build the first DNS label of a subdomain preview:
 * `<port>-<label>` (public) or `<port>-<label>-<token>` (private).
 * Throws `Validation` when it would exceed the 63-char DNS label limit.
 */
export function encodePreviewSubdomain(
  id: string,
  port: number,
  token?: string
): string {
  const label = encodeSandboxLabel(id);
  const sub = token ? `${port}-${label}-${token}` : `${port}-${label}`;
  if (sub.length > MAX_DNS_LABEL_LENGTH) {
    throw cfErr(
      "Validation",
      `Sandbox id '${id}' is too long for a subdomain preview: the host label would be ${sub.length} characters (DNS maximum is ${MAX_DNS_LABEL_LENGTH}). Use a shorter sandbox name or a UUID, or use path previews (\`previewOrigin\`).`
    );
  }
  return sub;
}

/** Inverse of {@link encodePreviewSubdomain}; `undefined` for anything else. */
export function parsePreviewSubdomain(
  sub: string
): { port: number; id: string; token?: string } | undefined {
  if (sub.length > MAX_DNS_LABEL_LENGTH) {
    return undefined;
  }
  const parts = sub.split("-");
  if (parts.length !== 2 && parts.length !== 3) {
    return undefined;
  }
  const [portStr, label, token] = parts as [string, string, string | undefined];
  const port = Number(portStr);
  if (
    !/^\d{1,5}$/.test(portStr) ||
    String(port) !== portStr ||
    port < 1 ||
    port > 65_535
  ) {
    return undefined;
  }
  if (token !== undefined && !isPreviewToken(token)) {
    return undefined;
  }
  const id = decodeSandboxLabel(label);
  if (id === undefined) {
    return undefined;
  }
  return { id, port, ...(token === undefined ? {} : { token }) };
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
    const domain = opts.previewDomain.replace(/^\.+/, "").toLowerCase();
    const host = encodePreviewSubdomain(
      opts.id,
      opts.port,
      opts.isPrivate ? opts.token : undefined
    );
    return {
      auth: opts.isPrivate ? { type: "signed-url" } : { type: "public" },
      port: opts.port,
      url: `https://${host}.${domain}/`,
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
