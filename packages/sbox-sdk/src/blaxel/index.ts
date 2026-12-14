/**
 * `sbox-sdk/blaxel` — adapter for Blaxel (`@blaxel/core` >= 0.3, `SandboxInstance`).
 *
 * Blaxel sandboxes are "perpetual": an idle sandbox drops into standby on its
 * own and resumes (memory, processes and files intact) on the next request,
 * so there is no explicit pause. `stop()` archives the sandbox (filesystem
 * kept in cold storage, memory dropped); `connect()` unarchives it again.
 * `destroy()` deletes it.
 *
 * - exec is `process.exec` with native `env` / `workingDir` / `timeout`,
 *   streamed through `onStdout` / `onStderr` (stdout and stderr separate) and
 *   killed by process name. Background processes follow `streamLogs`.
 * - files use the binary-safe `fs.readBinary` / `fs.writeBinary` plus native
 *   `ls` / `mkdir` / `rm` / `watch`.
 * - previews are public or private; private previews mint a token that works
 *   as the `bl_preview_token` query parameter (browser-safe).
 * - snapshots capture memory + processes; `fork()` copies live state.
 * - templates build with `ImageInstance` in your workspace (registry image,
 *   or a Dockerfile translated into builder calls).
 *
 * Credentials are per provider: a `blaxel({ apiKey, workspace })` sends every
 * request, control plane and data plane, with its own key, so providers with
 * different keys can share a process. `@blaxel/core` itself keeps one
 * process-wide login (`initialize()` / its `settings`); the adapter never
 * writes it, and reads it only when no API key is given at all (ambient mode:
 * `BL_CLIENT_CREDENTIALS` or `bl login`, one identity per process).
 *
 * Requires the optional peer dependency `@blaxel/core`.
 */
import type {
  EnvVar,
  Preview as BlaxelPreviewModel,
  PreviewToken as BlaxelPreviewToken,
  SandboxCreateConfiguration,
  SandboxInstance,
  SandboxSnapshot,
  Volume,
} from "@blaxel/core";

import {
  AsyncQueue,
  defaultTemplateName,
  defineProvider,
  loadTemplateContext,
  parseDockerfile,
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
  DriverTemplates,
  DriverVolumes,
  EgressPolicy,
  ExecOptions,
  FileBody,
  FileInfo,
  FsEvent,
  ListFilter,
  OutputEvent,
  Preview,
  ProcessInfo,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SecretRef,
  SnapshotRef,
  TemplateRef,
  VolumeInfo,
} from "../adapter/index.js";

type Mod = typeof import("@blaxel/core");
type SandboxModel = Awaited<ReturnType<typeof SandboxInstance.delete>>;
type SandboxNetworkConfig = NonNullable<SandboxCreateConfiguration["network"]>;
type SandboxLifecycleConfig = NonNullable<
  SandboxCreateConfiguration["lifecycle"]
>;
type ProxyRoute = NonNullable<
  NonNullable<SandboxNetworkConfig["proxy"]>["routing"]
>[number];
type SandboxBody = Parameters<Mod["createSandbox"]>[0]["body"];
/** What `SandboxInstance` is constructed from: a record plus its binding. */
type SandboxConfig = ConstructorParameters<Mod["SandboxInstance"]>[0];
/** The SDK's HTTP client type; one is built per provider (see `scopedClient`). */
type ApiClient = SandboxInstance["process"]["client"];
type BlaxelSnapshot = SandboxSnapshot;
type BlaxelVolume = Volume;
type PreviewModel = BlaxelPreviewModel;
type PreviewTokenModel = BlaxelPreviewToken;
interface PageQuery {
  cursor?: string;
  limit?: number;
  q?: string;
}
/** A list response: a bare array (older API versions) or a cursor page. */
type Page<T> = T[] | { data?: T[]; meta?: { nextCursor?: string } };
type ImageBuilder = ReturnType<Mod["ImageInstance"]["fromRegistry"]>;

export interface BlaxelOptions {
  /**
   * Blaxel API key. Falls back to `BL_API_KEY`. With a key, this provider
   * sends it on every request and shares nothing with other providers in the
   * process. With no key at all the adapter uses the Blaxel SDK's own login
   * (`BL_CLIENT_CREDENTIALS` or `bl login`), which is one identity per process.
   */
  apiKey?: string;
  /**
   * Blaxel workspace. Falls back to `BL_WORKSPACE`. Required with an API key.
   * Without a key it must name the workspace of the process's Blaxel login.
   */
  workspace?: string;
  /** Default image when a spec has no `template`. Default `blaxel/base-image:latest`. */
  image?: string;
  /** Default memory (MB) for new sandboxes. CPU scales with memory (2048 MB per vCPU). */
  memory?: number;
  /** Default region, e.g. `us-pdx-1`. Falls back to `BL_REGION`. */
  region?: string;
  /** Lifetime of tokens minted for private previews. Default 24 h. */
  previewTokenTtlMs?: number;
  /**
   * Turn on the `proxy` firewall ruleset when a create-time egress policy
   * restricts traffic, so tools that ignore `HTTP(S)_PROXY` are filtered too.
   * Rulesets can only be set at creation. Default true.
   */
  egressFirewall?: boolean;
}

export const BLAXEL_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "native",
  fork: "native",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "unsupported",
  pause: "unsupported",
  privatePreview: "native",
  proxiedFetch: "native",
  pty: "unsupported",
  region: "native",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "native",
  streaming: "native",
  templateBuild: "native",
  volumes: "native",
} as const satisfies CapabilityMap;

export type BlaxelCaps = typeof BLAXEL_CAPS;
export type BlaxelRaw = SandboxInstance;

const BLAXEL_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true, // process.exec takes { env, workingDir }
  preservesDiskOnStop: true, // archive keeps the filesystem
  preservesMemoryOnPause: true, // automatic standby keeps memory + processes
  previewBrowserAuth: true, // bl_preview_token query parameter
  previewModel: "subdomain",
  templateSources: ["dockerfile", "image"],
  idempotency: "exact", // createIfNotExists on a name derived from the key
  limits: {
    idleTimeoutStepMs: 1000,
    maxAgeStepMs: 1000,
    minIdleTimeoutMs: 60_000,
    minMaxAgeMs: 300_000,
  },
  specSupport: {
    diskMB: "ignored",
    gpu: "rejected",
    idleTimeoutMs: "approximate",
    maxAgeMs: "approximate",
    shmMB: "ignored",
    vcpus: "approximate",
  },
};

const PROVIDER = "blaxel";
const DEFAULT_IMAGE = "blaxel/base-image:latest";
const PREVIEW_TOKEN_PARAM = "bl_preview_token";
const TEMPLATE_KEY_LABEL = "sbox-template-cache-key";
const TEMPLATE_AUTO_LABEL = "x-blaxel-auto-generated";
const MAX_NAME = 49;

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Every Blaxel deployment status (plus the RUNNING/STANDBY runtime state) → SandboxState. */
export function mapBlaxelState(status: string | undefined): SandboxState {
  switch ((status ?? "").toUpperCase()) {
    // Standby is transparent (any request resumes it), so DEPLOYED is running.
    case "DEPLOYED": {
      return "running";
    }
    case "UPLOADING":
    case "BUILDING":
    case "BUILT":
    case "DEPLOYING":
    case "UNARCHIVING": {
      return "creating";
    }
    case "ARCHIVING":
    case "DEACTIVATING": {
      return "suspending";
    }
    case "ARCHIVED": {
      return "archived";
    }
    case "DEACTIVATED": {
      return "stopped";
    }
    case "DELETING":
    case "TERMINATED": {
      return "destroyed";
    }
    case "FAILED": {
      return "error";
    }
    default: {
      return "unknown";
    }
  }
}

/** Blaxel duration string, rounded up to whole seconds and clamped to `minSec`. */
export function blaxelDuration(ms: number, minSec = 0): string {
  return `${Math.max(minSec, Math.ceil(ms / 1000))}s`;
}

function errorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const e = err as Record<string, unknown>;
  const pick = (v: unknown): number | undefined =>
    typeof v === "number" && v >= 100 && v < 600 ? v : undefined;
  const nested = (v: unknown, k: string): unknown =>
    v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  return (
    pick(e.status) ??
    pick(e.statusCode) ??
    pick(e.status_code) ??
    pick(e.code) ??
    pick(nested(e.error, "status")) ??
    pick(nested(e.response, "status")) ??
    pick(nested(e.data, "status_code")) ??
    pick(nested(e.data, "code")) ??
    pick(nested(nested(e.data, "error"), "status"))
  );
}

function errorCodeString(err: unknown): string {
  if (!err || typeof err !== "object") {
    return "";
  }
  const e = err as Record<string, unknown>;
  const nested = (v: unknown, k: string): unknown =>
    v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
  for (const v of [
    e.code,
    nested(e.error, "code"),
    nested(e.data, "code"),
    nested(nested(e.data, "error"), "code"),
  ]) {
    if (typeof v === "string") {
      return v.toUpperCase();
    }
  }
  return "";
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    if (typeof e.message === "string") {
      return e.message;
    }
    if (typeof e.error === "string") {
      return e.error;
    }
    const inner = e.error as Record<string, unknown> | undefined;
    if (inner && typeof inner.message === "string") {
      return inner.message;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
  return String(err);
}

/** Normalize Blaxel SDK / API errors into the sbox taxonomy. */
export function mapBlaxelError(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) {
    return err;
  }
  const status = errorStatus(err);
  const code = errorCodeString(err);
  const message = errorMessage(err);
  const init = { cause: err, provider: PROVIDER, status };
  const name = err instanceof Error ? err.name : "";
  if (
    status === 401 ||
    status === 403 ||
    name === "CredentialsError" ||
    /^(UNAUTHORIZED|AUTHENTICATION_|TOKEN_REVOKED|FORBIDDEN|WORKSPACE_REQUIRED)/.test(
      code
    ) ||
    /unauthori[sz]ed|forbidden|invalid (api )?key|credentials/i.test(message)
  ) {
    return new SandboxError("Unauthorized", message, init);
  }
  if (
    status === 429 ||
    /QUOTA|RATE_LIMIT|USAGE_LIMIT/.test(code) ||
    /quota|rate limit|too many requests/i.test(message)
  ) {
    return new SandboxError("QuotaExceeded", message, {
      ...init,
      retryable: true,
    });
  }
  if (
    status === 404 ||
    code.endsWith("NOT_FOUND") ||
    /not found|no such file|does not exist/i.test(message)
  ) {
    return new SandboxError("NotFound", message, init);
  }
  if (
    status === 409 ||
    code === "SANDBOX_ALREADY_EXISTS" ||
    /already exists/i.test(message)
  ) {
    return new SandboxError("Conflict", message, init);
  }
  if (
    status === 408 ||
    status === 504 ||
    /TIMEOUT/.test(code) ||
    /timed? ?out|did not finish in time/i.test(message)
  ) {
    return new SandboxError("Timeout", message, init);
  }
  if (status === 400 || status === 422) {
    return new SandboxError("Validation", message, init);
  }
  return new SandboxError("Provider", message, init);
}

function isNotFound(err: unknown): boolean {
  return mapBlaxelError(err)?.code === "NotFound";
}

function headerSecretValue(
  v: SecretRef | string,
  secrets: Record<string, string>
): string {
  if (typeof v === "string") {
    return v;
  }
  if (v.value === undefined) {
    throw new SandboxError(
      "Validation",
      `egress injection secret '${v.name}' needs an inline value (Blaxel stores proxy secrets per rule)`,
      { provider: PROVIDER }
    );
  }
  secrets[v.name] = v.value;
  return `{{SECRET:${v.name}}}`;
}

/** sbox `EgressPolicy` (+ egress-mode secrets) → Blaxel `network` config. */
export function toBlaxelNetwork(
  policy: EgressPolicy | undefined,
  opts: { firewall?: boolean; secrets?: SecretRef[] } = {}
): SandboxNetworkConfig | undefined {
  const egressSecrets = (opts.secrets ?? []).filter((s) => s.mode === "egress");
  if (!policy && egressSecrets.length === 0) {
    return undefined;
  }
  if (policy?.cidrs?.length || policy?.deny?.cidrs?.length) {
    throw new SandboxError(
      "Validation",
      "Blaxel egress rules are domain-based; CIDR rules are not supported",
      { provider: PROVIDER }
    );
  }
  const proxy: NonNullable<SandboxNetworkConfig["proxy"]> = {};
  const mode = policy?.mode ?? "allow-all";
  if (mode === "block-all") {
    proxy.forbiddenDomains = ["*"];
  } else {
    if (mode === "allow-list") {
      proxy.allowedDomains = [...(policy?.domains ?? [])];
    }
    if (policy?.deny?.domains?.length) {
      proxy.forbiddenDomains = [...policy.deny.domains];
    }
  }
  const routing: ProxyRoute[] = [];
  for (const inj of policy?.inject ?? []) {
    const secrets: Record<string, string> = {};
    const headers: Record<string, string> = {};
    for (const [h, v] of Object.entries(inj.headers)) {
      headers[h] = headerSecretValue(v, secrets);
    }
    routing.push({
      destinations: [...inj.domains],
      headers,
      ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    });
  }
  if (egressSecrets.length > 0 && !policy?.inject?.length) {
    throw new SandboxError(
      "Validation",
      "secrets with mode 'egress' need a matching network.inject rule",
      { provider: PROVIDER }
    );
  }
  proxy.routing = routing;
  const network: SandboxNetworkConfig = { proxy };
  if (opts.firewall && mode !== "allow-all") {
    network.firewall = { rulesets: ["proxy"] };
  }
  return network;
}

/** sbox lifecycle → Blaxel `ttl` (max age) + `ttl-idle` expiration policy. */
export function toBlaxelLifecycle(spec: ResolvedSandboxSpec): {
  ttl?: string;
  lifecycle?: SandboxLifecycleConfig;
} {
  const lc = spec.lifecycle ?? {};
  const maxAge = lc.maxAgeMs ?? spec.ttlMs;
  const onIdle = lc.onIdle ?? spec.onIdle;
  const out: { ttl?: string; lifecycle?: SandboxLifecycleConfig } = {};
  if (maxAge !== undefined) {
    out.ttl = blaxelDuration(maxAge, 300); // Blaxel minimum is 5m
  }
  // Idle sandboxes go to standby automatically (memory kept), so "pause" is
  // the platform default. Only "destroy" needs a policy; Blaxel has no
  // archive-on-idle action, so "stop" falls back to standby.
  if (
    lc.idleTimeoutMs !== undefined &&
    (onIdle === "destroy" || onIdle === undefined)
  ) {
    out.lifecycle = {
      expirationPolicies: [
        {
          action: "delete",
          type: "ttl-idle",
          value: blaxelDuration(lc.idleTimeoutMs, 60), // minimum 60s
        },
      ],
    };
  }
  return out;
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

/** Deterministic, Blaxel-valid sandbox name for an idempotency key. */
export async function nameFromIdempotencyKey(key: string): Promise<string> {
  return `sbox-${(await sha256Hex(key)).slice(0, 20)}`;
}

function shortId(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 8);
}

async function drain(body: FileBody): Promise<Uint8Array> {
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

function parentOf(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  return i <= 0 ? "/" : clean.slice(0, i);
}

function fsEventType(op: string): FsEvent["type"] {
  const first = op.split("|")[0] ?? op;
  if (first === "CREATE") {
    return "create";
  }
  if (first === "REMOVE" || first === "RENAME") {
    return "delete";
  }
  return "modify";
}

function snapshotRef(s: BlaxelSnapshot): SnapshotRef {
  return {
    createdAt: s.createdAt ? new Date(s.createdAt) : undefined,
    id: s.id,
    includesMemory: true, // Blaxel snapshots capture memory + processes
    name: s.name,
    provider: PROVIDER,
    raw: s,
  };
}

function volumeInfo(v: BlaxelVolume): VolumeInfo {
  const created = v.metadata?.createdAt;
  return {
    createdAt: created ? new Date(created) : undefined,
    id: v.metadata.name,
    name: v.metadata.displayName ?? v.metadata.name,
    raw: v,
    region: v.spec?.region,
    sizeMB: v.spec?.size,
  };
}

function infoFrom(
  model: {
    metadata: SandboxModel["metadata"];
    status?: SandboxModel["status"];
  },
  raw: unknown
): SandboxInfo {
  const created = model.metadata?.createdAt;
  return {
    createdAt: created ? new Date(created) : undefined,
    id: model.metadata.name,
    metadata: { ...model.metadata.labels },
    name: model.metadata.name,
    provider: PROVIDER,
    raw,
    state: mapBlaxelState(model.status),
  };
}

// ---------------------------------------------------------------------------
// Dockerfile → ImageInstance builder calls
// ---------------------------------------------------------------------------

function splitWords(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of s.matchAll(re)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

function parseKeyValues(args: string): Record<string, string> {
  const words = splitWords(args);
  if (words.length >= 2 && !words[0]!.includes("=")) {
    // legacy `ENV KEY value with spaces`
    return {
      [words[0]!]: args
        .slice(args.indexOf(words[0]!) + words[0]!.length)
        .trim(),
    };
  }
  const out: Record<string, string> = {};
  for (const w of words) {
    const i = w.indexOf("=");
    if (i > 0) {
      out[w.slice(0, i)] = w.slice(i + 1);
    }
  }
  return out;
}

function execForm(args: string): string {
  const t = args.trim();
  if (t.startsWith("[")) {
    try {
      const arr = JSON.parse(t) as unknown;
      if (Array.isArray(arr)) {
        return arr.map(String).join(" ");
      }
    } catch {
      // fall through: treat as shell form
    }
  }
  return t;
}

interface DockerPlan {
  base: string;
  steps: ((img: ImageBuilder, ctxDir: string | undefined) => ImageBuilder)[];
  skipped: string[];
  needsContext: boolean;
}

/** Translate a single-stage Dockerfile into `ImageInstance` calls. */
export function planDockerfile(dockerfile: string): DockerPlan {
  const plan: DockerPlan = {
    base: "",
    needsContext: false,
    skipped: [],
    steps: [],
  };
  for (const ins of parseDockerfile(dockerfile)) {
    const { op, args } = ins;
    if (op === "FROM") {
      if (plan.base) {
        throw new SandboxError(
          "Validation",
          "multi-stage Dockerfiles are not supported by the Blaxel image builder",
          { provider: PROVIDER }
        );
      }
      plan.base = splitWords(args).find((w) => !w.startsWith("--")) ?? "";
      continue;
    }
    if (!plan.base && op !== "ARG") {
      throw new SandboxError("Validation", "Dockerfile must start with FROM", {
        provider: PROVIDER,
      });
    }
    switch (op) {
      case "RUN": {
        const cmd = execForm(args.replace(/^(--\S+\s+)+/, ""));
        plan.steps.push((img) => img.runCommands(cmd));
        break;
      }
      case "ENV": {
        const vars = parseKeyValues(args);
        plan.steps.push((img) => img.env(vars));
        break;
      }
      case "LABEL": {
        const labels = parseKeyValues(args);
        plan.steps.push((img) => img.label(labels));
        break;
      }
      case "WORKDIR": {
        plan.steps.push((img) => img.workdir(args));
        break;
      }
      case "USER": {
        plan.steps.push((img) => img.user(args));
        break;
      }
      case "EXPOSE": {
        const ports = splitWords(args)
          .map((p) => Number.parseInt(p, 10))
          .filter((n) => Number.isFinite(n));
        plan.steps.push((img) => img.expose(...ports));
        break;
      }
      case "ARG": {
        const [k, ...rest] = args.split("=");
        const key = (k ?? "").trim();
        const def = rest.length > 0 ? rest.join("=").trim() : undefined;
        plan.steps.push((img) => img.arg(key, def));
        break;
      }
      case "COPY":
      case "ADD": {
        const words = splitWords(args);
        if (words.some((w) => w.startsWith("--from"))) {
          throw new SandboxError(
            "Validation",
            "COPY --from (multi-stage) is not supported by the Blaxel image builder",
            { provider: PROVIDER }
          );
        }
        const paths = words.filter((w) => !w.startsWith("--"));
        if (paths.length < 2) {
          throw new SandboxError("Validation", `bad ${op}: ${ins.raw}`, {
            provider: PROVIDER,
          });
        }
        if (op === "ADD" && /^https?:\/\//.test(paths[0]!)) {
          throw new SandboxError("Validation", "ADD <url> is not supported", {
            provider: PROVIDER,
          });
        }
        const dest = paths.at(-1)!;
        const sources = paths.slice(0, -1);
        plan.needsContext = true;
        plan.steps.push((img, ctxDir) => {
          if (!ctxDir) {
            throw new SandboxError(
              "Validation",
              `${op} needs a build context`,
              {
                provider: PROVIDER,
              }
            );
          }
          return copyFromContext(img, ctxDir, sources, dest);
        });
        break;
      }
      default: {
        // CMD/ENTRYPOINT would replace Blaxel's sandbox-api entrypoint (the
        // sandbox would stop answering); metadata-only ops have no effect.
        plan.skipped.push(ins.raw);
      }
    }
  }
  if (!plan.base) {
    throw new SandboxError("Validation", "Dockerfile has no FROM", {
      provider: PROVIDER,
    });
  }
  return plan;
}

// Node-only helpers, resolved lazily so the subpath stays portable.
let nodeFs: typeof import("node:fs") | undefined;
let nodePath: typeof import("node:path") | undefined;

function copyFromContext(
  img: ImageBuilder,
  ctxDir: string,
  sources: string[],
  dest: string
): ImageBuilder {
  const fs = nodeFs!;
  const path = nodePath!;
  let out = img;
  for (const src of sources) {
    const rel = src.replace(/^\.\/?/, "");
    const abs = path.join(ctxDir, rel);
    const contextName =
      rel === "" ? "sbox-context" : `ctx-${rel.replaceAll(/[^\w.-]/g, "_")}`;
    const target =
      sources.length > 1 || dest.endsWith("/")
        ? joinPath(dest, path.basename(abs))
        : dest;
    out = fs.statSync(abs).isDirectory()
      ? out.addLocalDir(abs, rel === "" ? dest : target, contextName)
      : out.addLocalFile(abs, target, contextName);
  }
  return out;
}

function dockerConfigFor(
  image: string,
  auth: { username: string; password: string }
): Record<string, unknown> {
  const first = image.split("/")[0] ?? "";
  const host =
    image.includes("/") && (first.includes(".") || first.includes(":"))
      ? first
      : "https://index.docker.io/v1/";
  return {
    auths: { [host]: { auth: btoa(`${auth.username}:${auth.password}`) } },
  };
}

// ---------------------------------------------------------------------------
// credentials: one binding per provider instance
// ---------------------------------------------------------------------------

/** What a control-plane call resolves to (the non-throwing hey-api shape). */
interface ApiResult<T> {
  data?: T;
  error?: unknown;
  response?: Response;
}

function apiError(
  res: ApiResult<unknown>,
  workspace: string | undefined
): Error {
  const status = res.response?.status;
  const body = res.error;
  const fields =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  let message = `Blaxel API request failed${status ? ` with status ${status}` : ""}`;
  if (typeof fields.message === "string" && fields.message) {
    message = fields.message;
  } else if (typeof fields.error === "string" && fields.error) {
    message = fields.error;
  } else if (typeof body === "string" && body.trim()) {
    message = body.trim().slice(0, 300);
  }
  if ((status === 401 || status === 403) && workspace) {
    // Name the workspace this provider is bound to, never the key.
    message += ` (Blaxel workspace '${workspace}')`;
  }
  return Object.assign(new Error(message), {
    code: fields.code,
    data: body,
    name: "BlaxelApiError",
    status,
  });
}

async function unwrap<T>(
  pending: Promise<ApiResult<T>>,
  workspace: string | undefined
): Promise<T> {
  const res = await pending;
  if (
    res.response?.ok === false ||
    (res.data === undefined && res.error !== undefined)
  ) {
    throw apiError(res, workspace);
  }
  return res.data as T;
}

/**
 * Every control-plane request the adapter makes. This table is the only place
 * that calls `@blaxel/core`'s generated API functions, and each entry passes
 * `client`, so no call can fall back to the SDK's process-wide client by
 * omission. `client` is this provider's own (explicit credentials) or
 * `undefined` (ambient mode: the SDK's own login).
 */
function controlPlane(
  mod: Mod,
  client: ApiClient | undefined,
  workspace: string | undefined
) {
  const ok = <T>(pending: Promise<ApiResult<T>>): Promise<T> =>
    unwrap(pending, workspace);
  return {
    archiveSandbox: (sandboxName: string) =>
      ok<SandboxModel>(mod.archiveSandbox({ client, path: { sandboxName } })),
    /** Raw result: create decides on the status (retry, 504 wait, conflict). */
    createSandbox: (
      body: SandboxBody,
      query: { createIfNotExist?: boolean; upload?: boolean }
    ): Promise<ApiResult<SandboxModel>> =>
      mod.createSandbox({
        body,
        client,
        query: query as { createIfNotExist?: boolean },
      }),
    createSandboxPreview: (sandboxName: string, body: PreviewModel) =>
      ok<PreviewModel>(
        mod.createSandboxPreview({ body, client, path: { sandboxName } })
      ),
    createSandboxPreviewToken: (
      sandboxName: string,
      previewName: string,
      expiresAt: Date
    ) =>
      ok<PreviewTokenModel>(
        mod.createSandboxPreviewToken({
          body: {
            metadata: { name: `token-${Date.now()}` },
            spec: { expiresAt: expiresAt.toISOString() },
          },
          client,
          path: { previewName, sandboxName },
        })
      ),
    createSnapshot: (sandboxName: string, name: string | undefined) =>
      ok<BlaxelSnapshot>(
        mod.createSnapshot({
          body: {
            ...(name === undefined ? {} : { name }),
            source: { kind: "sandbox", name: sandboxName },
          },
          client,
        })
      ),
    createVolume: (body: BlaxelVolume) =>
      ok<BlaxelVolume>(mod.createVolume({ body, client })),
    deleteSandbox: (sandboxName: string) =>
      ok<SandboxModel>(mod.deleteSandbox({ client, path: { sandboxName } })),
    deleteSnapshot: (snapshotName: string) =>
      ok<unknown>(mod.deleteSnapshot({ client, path: { snapshotName } })),
    deleteVolume: (volumeName: string) =>
      ok<unknown>(mod.deleteVolume({ client, path: { volumeName } })),
    forkSandbox: (sandboxName: string, targetName: string) =>
      ok<{ name?: string }>(
        mod.forkSandbox({
          body: { targetName, targetType: "sandbox" },
          client,
          path: { sandboxName },
        })
      ),
    forkSnapshot: (
      snapshotName: string,
      targetName: string,
      envs: { name: string; value: string }[]
    ) =>
      ok<{ name?: string }>(
        mod.forkSnapshot({
          body: {
            targetName,
            targetType: "sandbox",
            ...(envs.length > 0 ? { envs } : {}),
          },
          client,
          path: { snapshotName },
        })
      ),
    getSandbox: (sandboxName: string) =>
      ok<SandboxModel>(mod.getSandbox({ client, path: { sandboxName } })),
    getSandboxPreview: (sandboxName: string, previewName: string) =>
      ok<PreviewModel>(
        mod.getSandboxPreview({ client, path: { previewName, sandboxName } })
      ),
    getSnapshot: (snapshotName: string) =>
      ok<BlaxelSnapshot>(mod.getSnapshot({ client, path: { snapshotName } })),
    getVolume: (volumeName: string) =>
      ok<BlaxelVolume>(mod.getVolume({ client, path: { volumeName } })),
    listSandboxPreviewTokens: (sandboxName: string, previewName: string) =>
      ok<PreviewTokenModel[]>(
        mod.listSandboxPreviewTokens({
          client,
          path: { previewName, sandboxName },
        })
      ),
    listSandboxPreviews: (sandboxName: string) =>
      ok<PreviewModel[]>(
        mod.listSandboxPreviews({ client, path: { sandboxName } })
      ),
    listSandboxSnapshots: (sandboxName: string) =>
      ok<BlaxelSnapshot[]>(
        mod.listSandboxSnapshots({ client, path: { sandboxName } })
      ),
    listSandboxes: (query: PageQuery) =>
      ok<Page<SandboxModel>>(mod.listSandboxes({ client, query })),
    listVolumes: (query: PageQuery) =>
      // The list items are the lite shape; the adapter reads only fields
      // (name, size, region, createdAt) that both shapes carry.
      ok<Page<BlaxelVolume>>(
        mod.listVolumes({ client, query }) as Promise<
          ApiResult<Page<BlaxelVolume>>
        >
      ),
    restoreSandboxSnapshot: (sandboxName: string, snapshotId: string) =>
      ok<unknown>(
        mod.restoreSandboxSnapshot({
          client,
          path: { sandboxName, snapshotId },
        })
      ),
    unarchiveSandbox: (sandboxName: string) =>
      ok<SandboxModel>(mod.unarchiveSandbox({ client, path: { sandboxName } })),
    updateSandbox: (sandboxName: string, body: SandboxBody) =>
      ok<SandboxModel>(
        mod.updateSandbox({ body, client, path: { sandboxName } })
      ),
    /** Raw result: the image build reads the upload URL off the response. */
    uploadSandbox: (
      sandboxName: string,
      body: SandboxBody
    ): Promise<ApiResult<SandboxModel>> =>
      mod.updateSandbox({
        body,
        client,
        path: { sandboxName },
        // not in the generated types: asks for a signed upload URL
        query: { upload: true } as unknown as undefined,
      }),
  };
}

type ControlPlane = ReturnType<typeof controlPlane>;

/** A sandbox record plus the SDK instance that talks to its data plane. */
interface Bound {
  /** The object the instance's sub-APIs read; refreshed in place. */
  config: SandboxConfig;
  inst: SandboxInstance;
}

/** One provider's view of Blaxel: its credentials, and nothing process-wide. */
interface Runtime {
  mod: Mod;
  cp: ControlPlane;
  /** Wrap a sandbox record in an SDK instance bound to this provider. */
  bind(model: SandboxModel): Bound;
  /** Refresh a bound sandbox from a newer record, keeping its binding. */
  rebind(bound: Bound, model: SandboxModel): void;
  workspace: string | undefined;
  /** `BL_REGION`, the SDK's default region. */
  region: string | undefined;
}

type EnvReader = (name: string) => string | undefined;

/** Blaxel's own view of the environment (`.env`, `blaxel.toml`, process env). */
function envReader(mod: Mod): EnvReader {
  const source: Record<string, string | undefined> | undefined =
    (mod as { env?: Record<string, string | undefined> }).env ??
    (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process?.env;
  return (name) => {
    const v = source?.[name];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === name.toLowerCase() && typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

const CANNOT_SCOPE =
  "this @blaxel/core version cannot scope credentials to one provider: the adapter refuses to fall back to the SDK's process-wide credentials. Install a supported @blaxel/core (0.3.x)";

/**
 * A control-plane client that carries exactly these headers. `@blaxel/core`
 * does not export `createClient`, but an instance with a forced URL builds a
 * plain client from that URL and its own headers, with no interceptor reading
 * the process-wide settings. The result is checked before anything is sent.
 */
function scopedClient(
  mod: Mod,
  baseUrl: string,
  headers: Record<string, string>
): ApiClient {
  const client = new mod.SandboxInstance({
    forceUrl: baseUrl,
    headers,
    metadata: { name: "sbox-control-plane" },
    spec: {},
  }).process.client as ApiClient | undefined;
  const config = client?.getConfig?.();
  const requestHooks = (client?.interceptors?.request ?? {}) as {
    _fns?: unknown[];
    fns?: unknown[];
  };
  const hooked = [
    ...(requestHooks._fns ?? []),
    ...(requestHooks.fns ?? []),
  ].some(Boolean);
  if (
    !client ||
    !config ||
    hooked ||
    config.baseUrl !== baseUrl ||
    headerValue(config.headers, "authorization") !== headers.authorization ||
    headerValue(config.headers, "x-blaxel-workspace") !==
      headers["x-blaxel-workspace"]
  ) {
    throw new SandboxError("Provider", CANNOT_SCOPE, { provider: PROVIDER });
  }
  return client;
}

// Members of the SDK's `SandboxInstance` that go through its process-wide
// control-plane client. `@blaxel/core` offers no way to bind them to one
// provider, so on the `raw` of a provider that holds its own key they are
// refused. Checking that the process-wide login "is the same identity" first
// would not be enough: the SDK reads that login when it sends the request,
// after an await, so it can change in between. (The handle's own ports,
// snapshots, stop and destroy do not use these members.)
const RAW_CONTROL_PLANE_APIS = [
  "previews",
  "schedules",
  "sessions",
  "snapshots",
] as const;
const RAW_CONTROL_PLANE_METHODS = [
  "archive",
  "delete",
  "deleteSnapshot",
  "fork",
  "listSnapshots",
  "restore",
  "snapshot",
  "unarchive",
] as const;

/** Make `raw`'s control-plane members reject with `refusal(member)`. */
function guardRawControlPlane(
  inst: SandboxInstance,
  refusal: (member: string) => SandboxError
): void {
  const members = inst as unknown as Record<string, unknown>;
  const guarded =
    (member: string) =>
    // These are all async in the SDK: refuse the same way they fail.
    (): Promise<never> =>
      Promise.reject(refusal(member));
  for (const api of RAW_CONTROL_PLANE_APIS) {
    const original = members[api];
    if (!original || typeof original !== "object") {
      continue;
    }
    Object.defineProperty(inst, api, {
      configurable: true,
      enumerable: true,
      value: new Proxy(original, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function"
            ? guarded(`${api}.${String(prop)}`)
            : value;
        },
      }),
      writable: true,
    });
  }
  for (const method of RAW_CONTROL_PLANE_METHODS) {
    const original = members[method];
    if (typeof original !== "function") {
      continue;
    }
    Object.defineProperty(inst, method, {
      configurable: true,
      enumerable: false,
      value: guarded(method),
      writable: true,
    });
  }
}

function openRuntime(mod: Mod, opts: BlaxelOptions): Runtime {
  const env = envReader(mod);
  const region = env("BL_REGION");
  const apiKey = opts.apiKey ?? env("BL_API_KEY");

  if (!apiKey) {
    // Ambient mode: no key was given, so this provider is the process's own
    // Blaxel login (BL_CLIENT_CREDENTIALS or `bl login`). That login is one
    // identity per process by definition; it is read, never written.
    if (opts.workspace) {
      let ambient = "";
      try {
        ambient = mod.settings.workspace;
      } catch {
        // no login resolved
      }
      if (ambient !== opts.workspace) {
        throw new SandboxError(
          "Unauthorized",
          `blaxel({ workspace: '${opts.workspace}' }) needs an apiKey (option or BL_API_KEY). Without a key the adapter uses the Blaxel login of this process${ambient ? `, which is in workspace '${ambient}'` : ", and none was found"}; select a login workspace with BL_WORKSPACE, or pass apiKey.`,
          { provider: PROVIDER }
        );
      }
    }
    return {
      bind(model) {
        const config: SandboxConfig = { ...model };
        return { config, inst: new mod.SandboxInstance(config) };
      },
      cp: controlPlane(mod, undefined, opts.workspace),
      mod,
      rebind(bound, model) {
        Object.assign(bound.config, model);
      },
      region,
      workspace: opts.workspace,
    };
  }

  const workspace = opts.workspace ?? env("BL_WORKSPACE");
  if (!workspace) {
    throw new SandboxError(
      "Unauthorized",
      "Blaxel workspace is missing: pass `workspace` or set BL_WORKSPACE",
      { provider: PROVIDER }
    );
  }
  const prod = (env("BL_ENV") ?? "prod") === "prod";
  const baseUrl = (
    env("BL_API_URL") ??
    (prod ? "https://api.blaxel.ai/v0" : "https://api.blaxel.dev/v0")
  ).replace(/\/+$/, "");
  const runUrl = (
    env("BL_RUN_URL") ??
    (prod ? "https://run.blaxel.ai" : "https://run.blaxel.dev")
  ).replace(/\/+$/, "");
  // Constants of the installed SDK build; no credentials are read from it.
  let apiVersion: string | undefined;
  let sdkVersion = "unknown";
  try {
    apiVersion = mod.settings.apiVersion;
    sdkVersion = mod.settings.version;
  } catch {
    // older builds: let the API pick its default version
  }
  const headers: Record<string, string> = Object.freeze({
    authorization: `Bearer ${apiKey}`,
    "x-blaxel-workspace": workspace,
    ...(apiVersion ? { "Blaxel-Version": apiVersion } : {}),
    "User-Agent": `blaxel/sdk/typescript/${sdkVersion} sbox-sdk`,
  });
  const client = scopedClient(mod, baseUrl, headers);

  const rawRefusal = (member: string): SandboxError =>
    new SandboxError(
      "NotSupported",
      `raw.${member} goes through @blaxel/core's process-wide login, which cannot be scoped to this provider's credentials. Use the sandbox handle for ports, snapshots, fork, stop and destroy (raw.fs, raw.process and raw.fetch are bound to this provider). For the rest, use @blaxel/core directly with its own login: SandboxInstance.get(name).`,
      { provider: PROVIDER }
    );

  const sandboxUrl = (model: SandboxModel): string => {
    const name = model.metadata.name;
    // Same precedence as the SDK: a URL forced for this sandbox through the
    // environment, then the sandbox's own URL, then the workspace route.
    const forced = (
      mod as { getForcedUrl?: Mod["getForcedUrl"] }
    ).getForcedUrl?.("sandbox", name);
    const url =
      (forced ? String(forced) : undefined) ??
      model.metadata.url ??
      `${runUrl}/${workspace}/sandboxes/${name}`;
    return url.replace(/\/+$/, "");
  };

  return {
    bind(model) {
      // `forceUrl` + `headers` make every data-plane request of this instance
      // (process, fs, port fetch, log streams, reconnects) use these headers
      // instead of the process-wide settings. `headers` is non-enumerable so
      // the key does not show up when a handle's `raw` is logged or serialized.
      const config: SandboxConfig = { ...model, forceUrl: sandboxUrl(model) };
      Object.defineProperty(config, "headers", {
        configurable: false,
        enumerable: false,
        value: headers,
        writable: false,
      });
      const inst = new mod.SandboxInstance(config);
      guardRawControlPlane(inst, rawRefusal);
      return { config, inst };
    },
    cp: controlPlane(mod, client, workspace),
    mod,
    rebind(bound, model) {
      Object.assign(bound.config, model, { forceUrl: sandboxUrl(model) });
    },
    region,
    workspace,
  };
}

// ---------------------------------------------------------------------------
// control-plane flows the SDK only offers through its process-wide client
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// Follow `meta.nextCursor` until the listing ends, yielding every item.
async function* paged<T>(
  fetchPage: (query: PageQuery) => Promise<Page<T>>,
  query: PageQuery
): AsyncGenerator<T> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage(cursor ? { ...query, cursor } : query);
    const items = Array.isArray(page) ? page : (page?.data ?? []);
    yield* items;
    const next = Array.isArray(page) ? undefined : page?.meta?.nextCursor;
    if (!next) {
      return;
    }
    if (seen.has(next)) {
      throw new SandboxError(
        "Provider",
        "Blaxel pagination returned a repeated cursor",
        { provider: PROVIDER }
      );
    }
    seen.add(next);
    cursor = next;
  }
}

/** Shorthand create configuration → the API's sandbox body (SDK defaults). */
function sandboxBody(
  config: SandboxCreateConfiguration,
  region: string | undefined
): SandboxBody {
  return {
    metadata: { labels: config.labels, name: config.name },
    spec: {
      lifecycle: config.lifecycle,
      network: config.network,
      region: config.region || region,
      runtime: {
        envs: config.envs?.length ? config.envs : undefined,
        generation: "mk3",
        image: config.image || DEFAULT_IMAGE,
        memory: config.memory || 4096,
        ports: config.ports?.length ? config.ports : undefined,
        ...(config.ttl ? { ttl: config.ttl } : {}),
      },
      volumes: config.volumes?.length ? config.volumes : undefined,
    },
  } as SandboxBody;
}

// A create the API rejects at its credential check for a moment (generic 403
// UNAUTHORIZED, or 503 AUTHENTICATION_UNAVAILABLE) is answered before anything
// is created, so it is safe to send again. Same budget as the Blaxel SDK.
const CREATE_AUTH_RETRIES = 2;
const CREATE_GATEWAY_TIMEOUT_MAX_WAIT_MS = 120_000;
const ARCHIVE_MAX_WAIT_MS = 1_800_000;
const ARCHIVE_ENTRY_MAX_WAIT_MS = 30_000;
const ARCHIVE_POLL_MS = 2000;
const BUILD_TIMEOUT_MS = 900_000;
const BUILD_POLL_MS = 3000;

async function createSandboxRecord(
  rt: Runtime,
  body: SandboxBody,
  createIfNotExist: boolean
): Promise<SandboxModel> {
  for (let attempt = 1; ; attempt++) {
    const res = await rt.cp.createSandbox(
      body,
      createIfNotExist ? { createIfNotExist } : {}
    );
    if (res.response?.ok !== false && res.data !== undefined) {
      return res.data;
    }
    const status = res.response?.status;
    const code = errorCodeString(res.error);
    const transientAuth =
      (status === 403 && code === "UNAUTHORIZED") ||
      (status === 503 && code === "AUTHENTICATION_UNAVAILABLE");
    if (transientAuth && attempt <= CREATE_AUTH_RETRIES) {
      await sleep(Math.min(2000, 500 * 2 ** (attempt - 1)));
      continue;
    }
    const err = apiError(res, rt.workspace);
    const name = body.metadata?.name;
    if (status === 504 && name) {
      // The edge gave up on the connection while the control plane is still
      // deploying: wait for the record instead of failing the create.
      return waitAfterCreateTimeout(rt, name, err);
    }
    throw err;
  }
}

async function waitAfterCreateTimeout(
  rt: Runtime,
  name: string,
  createError: Error
): Promise<SandboxModel> {
  const deadline = Date.now() + CREATE_GATEWAY_TIMEOUT_MAX_WAIT_MS;
  for (let attempt = 1; Date.now() < deadline; attempt++) {
    await sleep(Math.min(5000, 1000 * 2 ** (attempt - 1)));
    let current: SandboxModel;
    try {
      current = await rt.cp.getSandbox(name);
    } catch (error) {
      if (isNotFound(error)) {
        continue; // the record can lag behind the accepted create
      }
      throw error;
    }
    if (current.status === "DEPLOYED") {
      return current;
    }
    if (current.status === "FAILED") {
      throw new SandboxError(
        "Provider",
        `sandbox '${name}' failed to deploy after the create timed out at the edge`,
        { cause: createError, provider: PROVIDER }
      );
    }
  }
  throw createError;
}

/** Wait until an archive or a restore, launched in the background, is done. */
async function waitForStatus(
  rt: Runtime,
  name: string,
  launched: SandboxModel,
  target: string,
  pending: ReadonlySet<string>,
  entry: string,
  action: string
): Promise<SandboxModel> {
  if (launched.status === target) {
    return launched;
  }
  const deadline = Date.now() + ARCHIVE_MAX_WAIT_MS;
  const entryDeadline = Date.now() + ARCHIVE_ENTRY_MAX_WAIT_MS;
  let started = false;
  for (;;) {
    await sleep(ARCHIVE_POLL_MS);
    const current = await rt.cp.getSandbox(name);
    const status = current.status ?? "";
    if (status === target) {
      return current;
    }
    if (pending.has(status)) {
      started = true;
    } else if (status === entry && !started && Date.now() < entryDeadline) {
      continue;
    } else {
      throw new SandboxError(
        "Provider",
        `sandbox '${name}' is ${status || "in an unknown state"} while it should ${action}`,
        { provider: PROVIDER }
      );
    }
    if (Date.now() >= deadline) {
      throw new SandboxError(
        "Timeout",
        `sandbox '${name}' is still ${status} after waiting to ${action}`,
        { provider: PROVIDER }
      );
    }
  }
}

async function archiveRecord(rt: Runtime, name: string): Promise<SandboxModel> {
  return waitForStatus(
    rt,
    name,
    await rt.cp.archiveSandbox(name),
    "ARCHIVED",
    new Set(["ARCHIVING"]),
    "DEPLOYED",
    "archive"
  );
}

async function unarchiveRecord(
  rt: Runtime,
  name: string
): Promise<SandboxModel> {
  return waitForStatus(
    rt,
    name,
    await rt.cp.unarchiveSandbox(name),
    "DEPLOYED",
    new Set(["UNARCHIVING", "DEPLOYING", "BUILDING", "UPLOADING"]),
    "ARCHIVED",
    "unarchive"
  );
}

function isArchived(status: string | undefined): boolean {
  return status === "ARCHIVED" || status === "ARCHIVING";
}

/** `previews.createIfNotExists`, against this provider's client. */
async function ensurePreview(
  rt: Runtime,
  sandboxName: string,
  preview: { name: string; port: number; public: boolean }
): Promise<PreviewModel> {
  // Checked before any request, like the SDK's own preview shorthand.
  if (
    !Number.isInteger(preview.port) ||
    preview.port < 1 ||
    preview.port > 65_535
  ) {
    throw new SandboxError(
      "Validation",
      "preview port must be an integer between 1 and 65535",
      { provider: PROVIDER }
    );
  }
  try {
    return await rt.cp.getSandboxPreview(sandboxName, preview.name);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
  try {
    return await rt.cp.createSandboxPreview(sandboxName, {
      metadata: { name: preview.name },
      spec: { port: preview.port, public: preview.public },
    });
  } catch (error) {
    if (mapBlaxelError(error)?.code !== "Conflict") {
      throw error;
    }
    return rt.cp.getSandboxPreview(sandboxName, preview.name);
  }
}

/** Reuse a preview token with at least an hour left, or mint a new one. */
async function previewToken(
  rt: Runtime,
  sandboxName: string,
  previewName: string,
  ttlMs: number
): Promise<{ expiresAt: Date; value: string }> {
  const tokens = await rt.cp.listSandboxPreviewTokens(sandboxName, previewName);
  // The clock is read after the listing, so a slow request does not eat into
  // the lifetime being asked for.
  const now = Date.now();
  const ceiling = now + ttlMs;
  const minValid = now + Math.min(3_600_000, ttlMs);
  let best: { expiresAt: Date; value: string } | undefined;
  for (const token of tokens) {
    const spec = token?.spec;
    const expiry = spec?.expiresAt ? Date.parse(spec.expiresAt) : Number.NaN;
    if (
      !spec?.token ||
      spec.expired === true ||
      !Number.isFinite(expiry) ||
      expiry < minValid ||
      expiry > ceiling
    ) {
      continue;
    }
    if (!best || expiry > best.expiresAt.getTime()) {
      best = { expiresAt: new Date(expiry), value: spec.token };
    }
  }
  if (best) {
    return best;
  }
  const expiresAt = new Date(Date.now() + ttlMs);
  const created = await rt.cp.createSandboxPreviewToken(
    sandboxName,
    previewName,
    expiresAt
  );
  return { expiresAt, value: created.spec?.token ?? "" };
}

// Build settings the control plane signed into the upload URL travel back as
// matching x-amz-meta-* headers, or storage rejects the upload.
const BUILD_UPLOAD_LABELS = [
  "x-blaxel-builder",
  "x-blaxel-experimental",
  "x-blaxel-build-memory",
  "x-blaxel-build-volume",
  "x-blaxel-build-region",
  "x-blaxel-build-cache",
];

function uploadHeaders(
  labels: Record<string, string> | undefined,
  uploadUrl: string
): Record<string, string> {
  const query = new URL(uploadUrl).searchParams;
  const signedList =
    query.get("X-Amz-SignedHeaders") ?? query.get("X-Goog-SignedHeaders");
  const signed = signedList
    ? new Set(signedList.split(";").map((h) => h.trim().toLowerCase()))
    : undefined;
  const headers: Record<string, string> = {
    "Content-Type": "application/zip",
  };
  for (const name of BUILD_UPLOAD_LABELS) {
    const value = labels?.[name];
    const header = `x-amz-meta-${name}`;
    if (
      typeof value === "string" &&
      value !== "" &&
      value.length <= 64 &&
      (!signed || signed.has(header))
    ) {
      headers[header] = value;
    }
  }
  return headers;
}

/**
 * The SDK's image builder with its helpers that touch no credentials. These
 * are private in its typings; `buildImage` checks they exist before use.
 */
interface ImageInternals {
  _createZip(buildDir: string): Promise<Uint8Array>;
  _prepareForSandbox(sandboxVersion?: string): {
    writeTemp(): string;
  };
}

/**
 * Build and deploy an image as a sandbox. `ImageInstance.build()` can only
 * authenticate with the process-wide settings, so it is never called: the
 * image is prepared and zipped with the SDK's credential-free helpers, and
 * the create, upload and polling requests are made here with this provider's
 * client.
 */
async function buildImage(
  rt: Runtime,
  img: ImageBuilder,
  options: {
    name: string;
    memory?: number;
    dockerConfig?: Record<string, unknown>;
    onStatusChange: (status: string) => void;
    fetch?: typeof fetch;
  }
): Promise<SandboxModel> {
  const internals = img as unknown as Partial<ImageInternals>;
  if (
    typeof internals._prepareForSandbox !== "function" ||
    typeof internals._createZip !== "function"
  ) {
    throw new SandboxError(
      "NotSupported",
      "this @blaxel/core version has no image builder the adapter can run with per-provider credentials",
      { provider: PROVIDER }
    );
  }
  nodeFs ??= await import("node:fs");
  nodePath ??= await import("node:path");
  const fs = nodeFs;
  const path = nodePath;
  const { name } = options;
  const buildDir = internals._prepareForSandbox("latest").writeTemp();
  try {
    if (options.dockerConfig) {
      // Where `bl deploy` puts registry credentials in the build context; the
      // builder pulls FROM images with them and leaves the file out.
      const configPath = path.join(buildDir, ".docker", "config.json");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(options.dockerConfig), {
        mode: 0o600,
      });
    }
    const zip = await internals._createZip(buildDir);
    const body = {
      metadata: { labels: { [TEMPLATE_AUTO_LABEL]: "true" }, name },
      spec: { runtime: { memory: options.memory ?? 4096 } },
    } as SandboxBody;

    // Update the sandbox if it exists, else create it; either answers with a
    // signed upload URL for the build context.
    let res = await rt.cp.uploadSandbox(name, body);
    if (res.response?.status === 404) {
      res = await rt.cp.createSandbox(body, { upload: true });
    }
    if (res.response?.ok === false || !res.response) {
      throw apiError(res, rt.workspace);
    }
    const uploadUrl = res.response.headers.get("x-blaxel-upload-url");
    if (!uploadUrl) {
      throw new SandboxError(
        "Provider",
        "Blaxel returned no upload URL for the image build",
        { provider: PROVIDER }
      );
    }
    // The upload URL is pre-signed: it is sent without this provider's key.
    const uploaded = await (options.fetch ?? globalThis.fetch)(uploadUrl, {
      body: zip as BodyInit,
      headers: uploadHeaders(
        res.data?.metadata?.labels ?? body.metadata?.labels,
        uploadUrl
      ),
      method: "PUT",
    });
    if (uploaded.status >= 400) {
      throw new SandboxError(
        "Provider",
        `image upload failed with status ${uploaded.status}`,
        { provider: PROVIDER, status: uploaded.status }
      );
    }

    const deadline = Date.now() + BUILD_TIMEOUT_MS;
    let last: string | undefined;
    let buildStarted = false;
    // Poll quickly at first (a cached build is done in a moment), then settle
    // on the builder's usual cadence.
    for (let poll = 0; ; poll++) {
      let current: SandboxModel | undefined;
      try {
        current = await rt.cp.getSandbox(name);
      } catch (error) {
        if (mapBlaxelError(error)?.code === "Unauthorized") {
          throw error;
        }
        // any other read error: keep polling, like the SDK builder
      }
      const status = current?.status;
      if (status && status !== last) {
        last = status;
        options.onStatusChange(status);
      }
      if (status && status !== "DEPLOYED") {
        buildStarted = true;
      }
      if (status === "FAILED") {
        throw new SandboxError(
          "Provider",
          `deployment failed for sandbox '${name}'`,
          { provider: PROVIDER }
        );
      }
      if (status === "TERMINATED") {
        throw new SandboxError("Provider", `sandbox '${name}' was terminated`, {
          provider: PROVIDER,
        });
      }
      // A rebuild starts out DEPLOYED: only a DEPLOYED seen after the build
      // began is the result.
      if (current && status === "DEPLOYED" && buildStarted) {
        return current;
      }
      if (Date.now() >= deadline) {
        throw new SandboxError(
          "Timeout",
          `deployment of '${name}' timed out after ${BUILD_TIMEOUT_MS / 1000} seconds`,
          { provider: PROVIDER }
        );
      }
      await sleep(Math.min(BUILD_POLL_MS, 250 * 2 ** poll));
    }
  } finally {
    // writeTemp() puts the build dir inside a `blaxel-image-*` temp dir of its
    // own. Remove that parent only when it is one; never a shared directory.
    const parent = path.resolve(buildDir, "..");
    const target = path.basename(parent).startsWith("blaxel-image-")
      ? parent
      : buildDir;
    try {
      fs.rmSync(target, { force: true, recursive: true });
    } catch {
      // best effort
    }
  }
}

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

/**
 * Blaxel provider. Each `blaxel()` call holds its own credentials: with an
 * API key (option or `BL_API_KEY`) every request it makes carries that key
 * and workspace, whatever other providers exist in the process. It never
 * calls `initialize()` and never writes `@blaxel/core`'s process-wide
 * settings.
 */
export const blaxel = defineProvider<BlaxelCaps, BlaxelRaw, BlaxelOptions>(
  (opts = {}) => {
    let rtPromise: Promise<Runtime> | undefined;
    const load = (): Promise<Runtime> => {
      // A provider keeps the runtime (and so the credentials) it first opened.
      // A failed setup is not kept: a missing login or workspace can be fixed
      // and the next call tries again.
      rtPromise ??= import("@blaxel/core")
        .then((mod) => openRuntime(mod, opts))
        .catch((error: unknown) => {
          rtPromise = undefined;
          throw error;
        });
      return rtPromise;
    };
    const tokenTtl = opts.previewTokenTtlMs ?? 24 * 60 * 60 * 1000;

    const makeHandle = (
      rt: Runtime,
      bound: Bound
    ): DriverHandle<SandboxInstance> => {
      const { cp } = rt;
      const { inst, config } = bound;
      const name = inst.metadata.name;
      const procs = new Set<string>();

      const followProcess = (
        procName: string,
        queue: AsyncQueue<OutputEvent>,
        killed: { value: boolean }
      ): void => {
        const stream = inst.process.streamLogs(procName, {
          onError: (e) => queue.fail(mapBlaxelError(e)),
          onStderr: (d) => queue.push({ data: d, type: "stderr" }),
          onStdout: (d) => queue.push({ data: d, type: "stdout" }),
        });
        void stream
          .wait()
          .then(() => inst.process.wait(procName, { maxWait: -1 }))
          .then((p) => {
            procs.delete(procName);
            queue.push({ exitCode: exitCodeOf(p, killed.value), type: "exit" });
            queue.close();
          })
          .catch((error) => queue.fail(mapBlaxelError(error)));
      };

      const exec = (cmd: string, eopts: ExecOptions): DriverExec => {
        const queue = new AsyncQueue<OutputEvent>();
        const procName = `sbox-${Date.now().toString(36)}-${shortId()}`;
        const killed = { value: false };
        const started = Date.now();
        procs.add(procName);
        void inst.process
          .exec({
            command: cmd,
            name: procName,
            onStderr: (d) => queue.push({ data: d, type: "stderr" }),
            onStdout: (d) => queue.push({ data: d, type: "stdout" }),
            waitForCompletion: true,
            ...(eopts.cwd ? { workingDir: eopts.cwd } : {}),
            ...(eopts.env && Object.keys(eopts.env).length > 0
              ? { env: eopts.env }
              : {}),
            ...(eopts.timeoutMs
              ? { timeout: Math.max(1, Math.ceil(eopts.timeoutMs / 1000)) }
              : {}),
          })
          .then((r) => {
            procs.delete(procName);
            const slack =
              eopts.timeoutMs === undefined
                ? 0
                : Math.min(50, Math.floor(eopts.timeoutMs / 4));
            if (
              !killed.value &&
              eopts.timeoutMs !== undefined &&
              r.status === "killed" &&
              Date.now() - started >= eopts.timeoutMs - slack
            ) {
              queue.fail(
                new SandboxError(
                  "Timeout",
                  `command timed out after ${eopts.timeoutMs}ms`,
                  { provider: PROVIDER, timedOut: true }
                )
              );
              return;
            }
            queue.push({ exitCode: exitCodeOf(r, killed.value), type: "exit" });
            queue.close();
          })
          .catch((error) => {
            procs.delete(procName);
            queue.fail(mapBlaxelError(error));
          });
        return {
          [Symbol.asyncIterator]: () => queue.iterator(),
          async kill() {
            killed.value = true;
            await inst.process.kill(procName).catch((error) => {
              if (!isNotFound(error)) {
                throw error;
              }
            });
          },
          pid: Promise.resolve(procName),
        };
      };

      const handle: DriverHandle<SandboxInstance> = {
        async connectProcess(processId: string): Promise<DriverProcess> {
          await inst.process.get(processId); // 404 → NotFound
          const queue = new AsyncQueue<OutputEvent>();
          const killed = { value: false };
          followProcess(processId, queue, killed);
          return {
            [Symbol.asyncIterator]: () => queue.iterator(),
            id: processId,
            async kill() {
              killed.value = true;
              await inst.process.kill(processId);
            },
            pid: Promise.resolve(processId),
            async writeStdin(data: Uint8Array) {
              await inst.process.writeStdin(processId, data);
            },
          };
        },

        async deleteSnapshot(ref: string): Promise<void> {
          await cp.deleteSnapshot(ref);
        },

        async destroy(): Promise<void> {
          try {
            await cp.deleteSandbox(name);
          } catch (error) {
            if (!isNotFound(error)) {
              throw error;
            }
          }
        },

        exec,

        async exposePort(
          port: number,
          popts: { private?: boolean }
        ): Promise<Preview> {
          const isPrivate = !!popts.private;
          const preview = await ensurePreview(rt, name, {
            name: `sbox-${port}-${isPrivate ? "private" : "public"}`,
            port,
            public: !isPrivate,
          });
          const url = preview.spec?.url ?? "";
          if (!isPrivate) {
            return { auth: { type: "public" }, port, url };
          }
          const expiresAt = new Date(Date.now() + tokenTtl);
          const token = await cp.createSandboxPreviewToken(
            name,
            preview.metadata.name,
            expiresAt
          );
          return {
            auth: {
              param: PREVIEW_TOKEN_PARAM,
              token: token.spec?.token ?? "",
              type: "query",
            },
            expiresAt,
            port,
            url,
          };
        },

        async fork(count: number): Promise<DriverHandle<SandboxInstance>[]> {
          const out: DriverHandle<SandboxInstance>[] = [];
          for (let i = 0; i < count; i++) {
            const target = `${name.slice(0, MAX_NAME - 9)}-f${shortId()}`;
            const res = await cp.forkSandbox(name, target);
            out.push(
              makeHandle(rt, rt.bind(await cp.getSandbox(res.name ?? target)))
            );
          }
          return out;
        },

        async getInfo(): Promise<SandboxInfo> {
          try {
            const model = await cp.getSandbox(name);
            return infoFrom(model, rt.bind(model).inst);
          } catch (error) {
            if (isNotFound(error)) {
              return {
                id: name,
                metadata: { ...inst.metadata.labels },
                name,
                provider: PROVIDER,
                raw: undefined,
                state: "destroyed",
              };
            }
            throw error;
          }
        },

        id: name,

        async killProcess(processId: string): Promise<void> {
          await inst.process.kill(processId);
        },

        async listDir(path: string): Promise<DirEntry[]> {
          const dir = await inst.fs.ls(path);
          return [
            ...(dir.subdirectories ?? []).map((d) => ({
              name: d.name,
              path: d.path || joinPath(path, d.name),
              type: "dir" as const,
            })),
            ...(dir.files ?? []).map((f) => ({
              name: f.name,
              path: f.path || joinPath(path, f.name),
              type: "file" as const,
            })),
          ];
        },

        async listPorts(): Promise<Preview[]> {
          const out: Preview[] = [];
          for (const p of await cp.listSandboxPreviews(name)) {
            const port = p.spec?.port;
            if (port === undefined) {
              continue;
            }
            const url = p.spec?.url ?? "";
            if (p.spec?.public) {
              out.push({ auth: { type: "public" }, port, url });
            } else {
              const token = await previewToken(
                rt,
                name,
                p.metadata.name,
                tokenTtl
              );
              out.push({
                auth: {
                  param: PREVIEW_TOKEN_PARAM,
                  token: token.value,
                  type: "query",
                },
                expiresAt: token.expiresAt,
                port,
                url,
              });
            }
          }
          return out;
        },

        async listProcesses(): Promise<ProcessInfo[]> {
          const list = await inst.process.list();
          return list
            .filter((p) => p.status === "running")
            .map((p) => ({ cmd: p.command, id: p.name || p.pid }));
        },

        async listSnapshots(): Promise<SnapshotRef[]> {
          return (await cp.listSandboxSnapshots(name)).map(snapshotRef);
        },

        async mkdir(path: string): Promise<void> {
          // Blaxel always creates parents; an existing directory is kept.
          await inst.fs.mkdir(path);
        },

        name,

        async proxyFetch(
          port: number,
          path: string | undefined,
          init: RequestInit | undefined
        ): Promise<Response> {
          return inst.fetch(port, path, init);
        },

        raw: inst,

        async readFile(path: string): Promise<Uint8Array> {
          const blob = await inst.fs.readBinary(path);
          return new Uint8Array(await blob.arrayBuffer());
        },

        async remove(path: string, recursive: boolean): Promise<void> {
          try {
            await inst.fs.rm(path, recursive);
          } catch (error) {
            if (!isNotFound(error)) {
              throw error;
            }
          }
        },

        async restoreSnapshot(ref: string): Promise<void> {
          await cp.restoreSandboxSnapshot(name, ref);
        },

        async setEgressPolicy(policy: EgressPolicy): Promise<void> {
          const network = toBlaxelNetwork(policy) ?? {};
          const current = await cp.getSandbox(name);
          const firewall = current.spec?.network?.firewall;
          await cp.updateSandbox(name, {
            ...current,
            spec: {
              ...current.spec,
              network: firewall ? { ...network, firewall } : network,
            },
          } as SandboxBody);
        },

        async setTimeout(ttlMs: number): Promise<void> {
          const current = await cp.getSandbox(name);
          await cp.updateSandbox(name, {
            ...current,
            spec: {
              ...current.spec,
              runtime: {
                ...current.spec?.runtime,
                ttl: blaxelDuration(ttlMs, 300),
              },
            },
          } as SandboxBody);
        },

        async snapshot(sopts: { name?: string }): Promise<SnapshotRef> {
          return snapshotRef(await cp.createSnapshot(name, sopts.name));
        },

        async spawn(cmd: string, eopts: ExecOptions): Promise<DriverProcess> {
          const procName = `sbox-${Date.now().toString(36)}-${shortId()}`;
          const started = await inst.process.exec({
            command: cmd,
            name: procName,
            stdin: true,
            waitForCompletion: false,
            ...(eopts.cwd ? { workingDir: eopts.cwd } : {}),
            ...(eopts.env && Object.keys(eopts.env).length > 0
              ? { env: eopts.env }
              : {}),
            ...(eopts.timeoutMs
              ? { timeout: Math.max(1, Math.ceil(eopts.timeoutMs / 1000)) }
              : {}),
          });
          const id = started.name || procName;
          procs.add(id);
          const queue = new AsyncQueue<OutputEvent>();
          const killed = { value: false };
          followProcess(id, queue, killed);
          return {
            [Symbol.asyncIterator]: () => queue.iterator(),
            id,
            async kill() {
              killed.value = true;
              await inst.process.kill(id);
            },
            pid: Promise.resolve(id),
            async writeStdin(data: Uint8Array) {
              await inst.process.writeStdin(id, data);
            },
          };
        },

        async stat(path: string): Promise<FileInfo> {
          try {
            const dir = await inst.fs.ls(path);
            return { path: dir.path || path, size: 0, type: "dir" };
          } catch {
            // not a directory (or missing): look it up in its parent
          }
          const clean = path.replace(/\/+$/, "");
          const base = clean.slice(clean.lastIndexOf("/") + 1);
          let parent;
          try {
            parent = await inst.fs.ls(parentOf(clean));
          } catch (error) {
            throw isNotFound(error)
              ? new SandboxError("NotFound", `not found: '${path}'`, {
                  cause: error,
                  provider: PROVIDER,
                })
              : error;
          }
          const file = parent.files?.find((f) => f.name === base);
          if (!file) {
            throw new SandboxError("NotFound", `not found: '${path}'`, {
              provider: PROVIDER,
            });
          }
          return {
            mtime: file.lastModified ? new Date(file.lastModified) : undefined,
            path: file.path || clean,
            size: file.size,
            type: "file",
          };
        },

        async stop(): Promise<void> {
          rt.rebind(bound, await archiveRecord(rt, name));
        },

        async resume(): Promise<void> {
          // Brings an archived (stopped) sandbox back; a no-op when running.
          if (isArchived(config.status)) {
            rt.rebind(bound, await unarchiveRecord(rt, name));
          }
        },

        async upload(path: string, data: FileBody): Promise<void> {
          await inst.fs.writeBinary(path, await drain(data));
        },

        watch(
          path: string,
          cb: (e: FsEvent) => void,
          recursive: boolean
        ): () => Promise<void> {
          const target = recursive ? `${path.replace(/\/+$/, "")}/**` : path;
          const w = inst.fs.watch(
            target,
            (ev) => {
              cb({
                path: joinPath(ev.path, ev.name),
                type: fsEventType(ev.op),
              });
            },
            { withContent: false }
          );
          return async () => {
            w.close();
          };
        },

        async writeFile(path: string, data: Uint8Array): Promise<void> {
          await inst.fs.writeBinary(path, data);
        },
      };
      return handle;
    };

    const createConfig = (
      spec: ResolvedSandboxSpec,
      name: string
    ): SandboxCreateConfiguration => {
      const envs: EnvVar[] = Object.entries(spec.env ?? {}).map(([k, v]) => ({
        name: k,
        value: v,
      }));
      const secretEnvs: EnvVar[] = [];
      for (const s of spec.secrets ?? []) {
        if (s.mode === "egress") {
          continue;
        }
        if (s.value === undefined) {
          throw new SandboxError(
            "Validation",
            `secret '${s.name}' needs an inline value: Blaxel has no named secret store for sandboxes`,
            { provider: PROVIDER }
          );
        }
        secretEnvs.push({ name: s.envVar ?? s.name, value: s.value });
      }
      const memory =
        spec.resources?.memoryMB ??
        (spec.resources?.vcpus ? spec.resources.vcpus * 2048 : undefined) ??
        opts.memory;
      const network = toBlaxelNetwork(spec.network, {
        firewall: opts.egressFirewall ?? true,
        secrets: spec.secrets,
      });
      const { ttl, lifecycle } = toBlaxelLifecycle(spec);
      const allEnvs = [...envs, ...secretEnvs];
      return {
        image: spec.template ?? opts.image ?? DEFAULT_IMAGE,
        name,
        ...(memory ? { memory } : {}),
        ...((spec.region ?? opts.region)
          ? { region: spec.region ?? opts.region }
          : {}),
        ...(allEnvs.length > 0 ? { envs: allEnvs } : {}),
        ...(spec.metadata && Object.keys(spec.metadata).length > 0
          ? { labels: { ...spec.metadata } }
          : {}),
        ...(spec.ports?.length
          ? { ports: spec.ports.map((p) => ({ protocol: "HTTP", target: p })) }
          : {}),
        ...(spec.volumes?.length
          ? {
              volumes: spec.volumes.map((v) => ({
                mountPath: v.mountPath,
                name: v.id,
                readOnly: v.readOnly ?? false,
              })),
            }
          : {}),
        ...(ttl ? { ttl } : {}),
        ...(lifecycle ? { lifecycle } : {}),
        ...(network ? { network } : {}),
      };
    };

    /** Replace the labels of a sandbox (read, then write back). */
    const setLabels = async (
      rt: Runtime,
      name: string,
      labels: Record<string, string>
    ): Promise<SandboxModel> => {
      const current = await rt.cp.getSandbox(name);
      return rt.cp.updateSandbox(name, {
        ...current,
        metadata: { ...current.metadata, labels },
      } as SandboxBody);
    };

    /** Boot from a snapshot: fork the workspace snapshot into a new sandbox. */
    const createFromSnapshot = async (
      rt: Runtime,
      spec: ResolvedSandboxSpec,
      name: string
    ): Promise<SandboxModel> => {
      const snap = await rt.cp.getSnapshot(spec.fromSnapshot!);
      const envs = Object.entries(spec.env ?? {}).map(([k, v]) => ({
        name: k,
        value: v,
      }));
      const res = await rt.cp.forkSnapshot(snap.id, name, envs);
      const target = res.name ?? name;
      if (spec.metadata && Object.keys(spec.metadata).length > 0) {
        return setLabels(rt, target, { ...spec.metadata });
      }
      return rt.cp.getSandbox(target);
    };

    const templates: DriverTemplates = {
      async build(spec, bopts, ctx) {
        const rt = await load();
        const { mod } = rt;
        let img: ImageBuilder;
        let tmpDir: string | undefined;
        let ctxDir: string | undefined;
        let dockerConfig: Record<string, unknown> | undefined;
        const source = spec.source;
        try {
          if ("image" in source && source.image !== undefined) {
            img = mod.ImageInstance.fromRegistry(source.image);
            if (source.registryAuth) {
              dockerConfig = dockerConfigFor(source.image, source.registryAuth);
            }
          } else if (
            "dockerfile" in source &&
            source.dockerfile !== undefined
          ) {
            const plan = planDockerfile(source.dockerfile);
            for (const line of plan.skipped) {
              bopts.onEvent({
                line: `skipped (not supported by the Blaxel builder): ${line}`,
                stream: "stderr",
                type: "log",
              });
            }
            if (plan.needsContext) {
              nodeFs ??= await import("node:fs");
              nodePath ??= await import("node:path");
              if (typeof source.context === "string") {
                ctxDir = nodePath.resolve(source.context);
              } else {
                const os = await import("node:os");
                tmpDir = nodeFs.mkdtempSync(
                  nodePath.join(os.tmpdir(), "sbox-blaxel-")
                );
                for (const [rel, data] of await loadTemplateContext(
                  source.context
                )) {
                  const abs = nodePath.join(tmpDir, rel);
                  nodeFs.mkdirSync(nodePath.dirname(abs), { recursive: true });
                  nodeFs.writeFileSync(abs, data);
                }
                ctxDir = tmpDir;
              }
            }
            img = mod.ImageInstance.fromRegistry(plan.base);
            for (const step of plan.steps) {
              img = step(img, ctxDir);
            }
          } else {
            throw new SandboxError(
              "NotSupported",
              "Blaxel templates build from a Dockerfile or a registry image",
              { provider: PROVIDER }
            );
          }
          if (spec.env && Object.keys(spec.env).length > 0) {
            img = img.env(spec.env);
          }
          if (spec.workdir) {
            img = img.workdir(spec.workdir);
          }
          if (spec.user) {
            img = img.user(spec.user);
          }
          img = img.label({ [TEMPLATE_KEY_LABEL]: spec.cacheKey });
          bopts.onEvent({ status: "building", type: "status" });
          const built = await buildImage(rt, img, {
            dockerConfig,
            fetch: ctx?.fetch,
            memory: spec.resources?.memoryMB,
            name: spec.name,
            onStatusChange: (status) =>
              bopts.onEvent({ line: status, step: "deploy", type: "log" }),
          });
          // Tag the backing sandbox so lookup(cacheKey) finds it again.
          try {
            await setLabels(rt, spec.name, {
              ...built.metadata?.labels,
              [TEMPLATE_KEY_LABEL]: spec.cacheKey,
            });
          } catch {
            // best effort: the name still encodes the cache key by default
          }
          return templateRef(built, spec.name, spec.cacheKey);
        } finally {
          if (tmpDir) {
            nodeFs?.rmSync(tmpDir, { force: true, recursive: true });
          }
        }
      },

      async *list() {
        const rt = await load();
        for await (const sb of paged(rt.cp.listSandboxes, {})) {
          const labels = sb.metadata.labels ?? {};
          if (labels[TEMPLATE_KEY_LABEL]) {
            yield templateRef(
              { metadata: sb.metadata, spec: sb.spec },
              sb.metadata.name,
              labels[TEMPLATE_KEY_LABEL]
            );
          }
        }
      },

      async lookup(idOrKey) {
        const rt = await load();
        const bare = idOrKey.replace(/^sandbox\//, "").replace(/:[^/]*$/, "");
        const candidates = [...new Set([bare, defaultTemplateName(idOrKey)])];
        for (const c of candidates) {
          try {
            const sb = await rt.cp.getSandbox(c);
            const labels = sb.metadata.labels ?? {};
            const isTemplate =
              labels[TEMPLATE_KEY_LABEL] !== undefined ||
              labels[TEMPLATE_AUTO_LABEL] === "true";
            if (isTemplate && sb.status === "DEPLOYED") {
              return templateRef(
                { metadata: sb.metadata, spec: sb.spec },
                c,
                labels[TEMPLATE_KEY_LABEL]
              );
            }
          } catch (error) {
            if (!isNotFound(error)) {
              throw error;
            }
          }
        }
        // Custom-named template: find it by its cache-key label.
        for await (const sb of paged(
          rt.cp.listSandboxes,
          idOrKey.length >= 2 ? { q: idOrKey } : {}
        )) {
          const labels = sb.metadata.labels ?? {};
          if (
            labels[TEMPLATE_KEY_LABEL] === idOrKey &&
            sb.status === "DEPLOYED"
          ) {
            return templateRef(
              { metadata: sb.metadata, spec: sb.spec },
              sb.metadata.name,
              idOrKey
            );
          }
        }
        return undefined;
      },
    };

    const volumes: DriverVolumes = {
      async create(spec) {
        const rt = await load();
        const region = spec.region ?? opts.region ?? rt.region;
        return volumeInfo(
          await rt.cp.createVolume({
            metadata: { displayName: spec.name, name: spec.name },
            spec: { size: spec.sizeMB || 1024, ...(region ? { region } : {}) },
          })
        );
      },
      async delete(id) {
        const rt = await load();
        await rt.cp.deleteVolume(id);
      },
      async get(idOrName) {
        const rt = await load();
        try {
          return volumeInfo(await rt.cp.getVolume(idOrName));
        } catch (error) {
          if (isNotFound(error)) {
            return undefined;
          }
          throw error;
        }
      },
      async *list() {
        const rt = await load();
        for await (const v of paged(rt.cp.listVolumes, {})) {
          yield volumeInfo(v);
        }
      },
    };

    const unarchiveIfNeeded = async (
      rt: Runtime,
      model: SandboxModel
    ): Promise<SandboxModel> =>
      isArchived(model.status)
        ? unarchiveRecord(rt, model.metadata.name)
        : model;

    const provider: SandboxProvider<BlaxelCaps, BlaxelRaw> = {
      capabilities: BLAXEL_CAPS,

      async connect(id: string): Promise<DriverHandle<SandboxInstance>> {
        const rt = await load();
        const model = await unarchiveIfNeeded(rt, await rt.cp.getSandbox(id));
        return makeHandle(rt, rt.bind(model));
      },

      async create(
        spec: ResolvedSandboxSpec,
        ctx: CallContext
      ): Promise<DriverHandle<SandboxInstance>> {
        const rt = await load();
        // A deterministic name makes a retried create return the same sandbox.
        const name =
          spec.name ??
          (ctx.idempotencyKey
            ? await nameFromIdempotencyKey(ctx.idempotencyKey)
            : `sbox-${shortId()}${shortId()}`);
        if (spec.fromSnapshot) {
          return makeHandle(
            rt,
            rt.bind(await createFromSnapshot(rt, spec, name))
          );
        }
        // An explicit name must be free (409 → Conflict); a derived one
        // returns the sandbox already holding it.
        const model = await createSandboxRecord(
          rt,
          sandboxBody(createConfig(spec, name), rt.region),
          !spec.name
        );
        return makeHandle(rt, rt.bind(model));
      },

      flags: BLAXEL_FLAGS,

      async getOrCreate(spec): Promise<DriverHandle<SandboxInstance>> {
        const rt = await load();
        const existing = await createSandboxRecord(
          rt,
          sandboxBody(
            createConfig({ ...spec, fromSnapshot: undefined }, spec.name),
            rt.region
          ),
          true
        );
        return makeHandle(rt, rt.bind(await unarchiveIfNeeded(rt, existing)));
      },

      async *list(filter: ListFilter | undefined): AsyncIterable<SandboxInfo> {
        const rt = await load();
        const wanted = Object.entries(filter?.metadata ?? {});
        const firstValue = wanted[0]?.[1];
        let n = 0;
        for await (const model of paged(rt.cp.listSandboxes, {
          limit: Math.min(200, Math.max(1, filter?.limit ?? 100)),
          ...(firstValue && firstValue.length >= 2 ? { q: firstValue } : {}),
        })) {
          if (filter?.limit !== undefined && n >= filter.limit) {
            return;
          }
          const info = infoFrom(model, undefined);
          if (wanted.some(([k, v]) => info.metadata[k] !== v)) {
            continue;
          }
          if (filter?.state && info.state !== filter.state) {
            continue;
          }
          n++;
          yield { ...info, raw: rt.bind(model).inst };
        }
      },

      mapError: mapBlaxelError,

      name: PROVIDER,

      templates,

      async verify() {
        const rt = await load();
        await rt.cp.listSandboxes({ limit: 1 });
        return rt.workspace ? { account: rt.workspace } : undefined;
      },

      volumes,
    };
    return provider;
  }
);

function exitCodeOf(
  p: { exitCode?: number; status?: string },
  killed: boolean
): number {
  const code = p.exitCode ?? 0;
  if (
    (p.status === "killed" || p.status === "stopped" || killed) &&
    code === 0
  ) {
    return 137;
  }
  if (p.status === "failed" && code === 0) {
    return 1;
  }
  return code;
}

function templateRef(
  built: { metadata?: SandboxModel["metadata"]; spec?: SandboxModel["spec"] },
  name: string,
  cacheKey: string | undefined
): TemplateRef {
  const created = built.metadata?.createdAt;
  return {
    cacheKey,
    createdAt: created ? new Date(created) : undefined,
    id: built.spec?.runtime?.image ?? `${name}:latest`,
    name,
    provider: PROVIDER,
    raw: built,
  };
}
