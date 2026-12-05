/**
 * A small typed `fetch` client for the Agent37 REST API. Agent37 ships no
 * TypeScript SDK (the `agent37` npm package is a CLI), so the request and
 * response shapes below are transcribed from the API reference at
 * https://www.agent37.com/docs/agents-api/overview. Only the fields the adapter
 * reads or writes are typed; everything else rides along untyped in `raw`.
 *
 * Two planes, one key:
 * - Sandbox API, `https://api.agent37.com/v1`: `Authorization: Bearer sk_live_…`.
 * - Everything on `agent37.app` (exec on `sandbox.agent37.app`, instance and
 *   preview URLs): the raw key as `X-Agent37-Key`.
 */

export const DEFAULT_API_URL = "https://api.agent37.com/v1";
export const DEFAULT_SANDBOX_URL = "https://sandbox.agent37.app/v1";
export const DEFAULT_PREVIEW_DOMAIN = "agent37.app";

/** Every documented instance `status` (Core concepts, "Conventions"). */
export type Agent37Status =
  | "provisioning"
  | "running"
  | "stopping"
  | "stopped"
  | "starting"
  | "restarting"
  | "updating"
  | "sleeping"
  | "waking"
  | "failed"
  | "deleting"
  | "deleted";

export type Agent37InstanceType = "default" | "vm" | "performance";

/** `"allow-all"`, `"deny-all"`, or an allow list of domains and IPv4 CIDRs. */
export type Agent37Network = "allow-all" | "deny-all" | { allow: string[] };

export interface Agent37Resources {
  /** vCPUs. */
  cpu: number;
  /** GB. */
  memory: number;
  /** GB. */
  disk?: number;
}

export interface Agent37PublicPort {
  port: number;
  url: string;
  domain_urls?: string[];
  prefix: string | null;
  label: string | null;
  created?: number;
}

/** The instance object (`/docs/agents-api/instances/object`). */
export interface Agent37Instance {
  id: string;
  status: Agent37Status | (string & Record<never, never>);
  status_reason?: {
    code: string;
    message: string;
    detail?: string;
    operation?: string;
    at?: number;
  } | null;
  template?: string;
  template_revision?: number | null;
  image_ref?: string | null;
  image_digest?: string | null;
  type?: Agent37InstanceType;
  region?: string;
  mount_path?: string;
  resources?: Agent37Resources;
  url?: string;
  domain_urls?: string[];
  public_ports?: Agent37PublicPort[];
  name?: string | null;
  metadata?: Record<string, string> | null;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_delete_seconds?: number | null;
  network?: Agent37Network;
  slept_at?: number | null;
  past_due?: boolean;
  /** Epoch seconds. */
  created?: number;
}

/** `POST /v1/instances` body; every field is optional. */
export interface Agent37CreateInstance {
  template?: string;
  resources?: Agent37Resources;
  type?: Agent37InstanceType;
  region?: string;
  name?: string;
  metadata?: Record<string, string>;
  env?: Record<string, string>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_delete_seconds?: number | null;
  public_ports?: { port: number; prefix?: string; label?: string }[];
  network?: Agent37Network;
  mount_path?: string;
}

/** `PATCH /v1/instances/{id}` body. */
export interface Agent37EditInstance {
  name?: string | null;
  metadata?: Record<string, string> | null;
  env?: Record<string, string | null>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_delete_seconds?: number | null;
  network?: Agent37Network;
}

/** `POST /v1/instances/{id}/fork` body; every field defaults to the source's. */
export interface Agent37ForkInstance {
  resources?: Partial<Agent37Resources>;
  name?: string;
  metadata?: Record<string, string>;
  auto_sleep?: boolean;
  idle_timeout_seconds?: number;
  auto_delete_seconds?: number | null;
}

/** Lifecycle acks (`stop`, `start`, `sleep`, ...) return `{ id, status }`. */
export interface Agent37Ack {
  id: string;
  status: Agent37Status | (string & Record<never, never>);
}

/** `POST /v1/instances/{id}/exec` body. */
export interface Agent37ExecRequest {
  command: string;
  /** Omit for the image's default user; `"root"` is the only other value. */
  user?: "root";
  background?: boolean;
  name?: string;
}

export interface Agent37ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  /** Either stream passed its 512 KB cap and was cut in the middle. */
  truncated: boolean;
}

export interface Agent37BackgroundResult {
  pid: number;
}

export interface Agent37SignedUrl {
  url: string;
  domain_urls?: string[];
  port: number;
  /** Epoch seconds. */
  expires_at: number;
}

export interface Agent37Metrics {
  series: {
    cpu_cores: [number, number][];
    memory_bytes: [number, number][];
    disk_bytes: [number, number][];
  };
  limits: { cpu_cores: number; memory_bytes: number; disk_bytes: number };
  hours: number;
  step_seconds: number;
  fetched_at: number;
}

/** The template object (`/docs/agents-api/templates#the-template-object`). */
export interface Agent37Template {
  name: string;
  scope: "system" | "workspace";
  status?: "ready" | "saving" | "failed";
  agents?: string[];
  revision?: number | null;
  image_ref?: string | null;
  image_digest?: string;
  description?: string | null;
  default_port?: number | null;
  entrypoint?: string[] | null;
  public?: boolean;
  created?: number | null;
  updated?: number | null;
}

/** `POST /v1/templates` body. */
export interface Agent37CreateTemplate {
  name: string;
  image_ref: string;
  registry_auth?: { username: string; password: string };
  description?: string;
  default_port?: number;
  entrypoint?: string[];
  public?: boolean;
}

export interface Agent37TemplateBuild {
  id: string;
  name: string;
  status: "created" | "building" | "ingesting" | "succeeded" | "failed";
  upload_url?: string;
  expires_at?: number;
  max_bytes?: number;
  error?: { code: string; message: string };
  template?: { name: string; revision: number; image_digest: string };
  created?: number;
  started?: number;
  finished?: number;
  /** Logs endpoint only. */
  offset?: number;
  /** Logs endpoint only. */
  data?: string;
}

/** `GET /v1/billing`. */
export interface Agent37Billing {
  balance_usd: number;
  tier: number;
  memory_limit_gb: number;
  instance_limit: number;
  past_due: boolean;
}

/**
 * A non-2xx answer from either plane. `code` comes from the JSON envelope:
 * `{ "error": { "code", "message", "detail"? } }` on the API catalogs, or the
 * flat `{ "error": "<code>", "message"? }` transport shape from the edge.
 */
export class Agent37ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly detail: string | undefined;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    extra: { detail?: string; retryAfter?: number } = {}
  ) {
    super(message);
    this.name = "Agent37ApiError";
    this.status = status;
    this.code = code;
    this.detail = extra.detail;
    this.retryAfter = extra.retryAfter;
  }
}

/** Parse either error envelope out of a response body. */
export function parseErrorBody(
  status: number,
  text: string,
  fallback: string
): { code?: string; message: string; detail?: string } {
  try {
    const body = JSON.parse(text) as {
      error?: string | { code?: string; message?: string; detail?: string };
      message?: string;
    };
    if (typeof body.error === "string") {
      return { code: body.error, message: body.message ?? body.error };
    }
    if (body.error && typeof body.error === "object") {
      return {
        code: body.error.code,
        detail: body.error.detail,
        message: body.error.message ?? body.error.code ?? fallback,
      };
    }
  } catch {
    // not JSON
  }
  return { message: text.trim() || `${fallback} (HTTP ${status})` };
}

export interface Agent37ClientOptions {
  apiKey: string;
  fetch: typeof fetch;
  apiUrl?: string;
  sandboxUrl?: string;
  signal?: AbortSignal;
}

const enc = encodeURIComponent;

export class Agent37Client {
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  readonly #sandbox: string;
  readonly #signal: AbortSignal | undefined;

  constructor(opts: Agent37ClientOptions) {
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#api = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.#sandbox = (opts.sandboxUrl ?? DEFAULT_SANDBOX_URL).replace(
      /\/+$/,
      ""
    );
    this.#signal = opts.signal;
  }

  /** Low-level request; resolves with the parsed JSON body (or undefined). */
  async request<T>(
    plane: "api" | "sandbox",
    method: string,
    path: string,
    body?: unknown,
    init: { signal?: AbortSignal; query?: Record<string, string> } = {}
  ): Promise<{ status: number; body: T }> {
    const base = plane === "api" ? this.#api : this.#sandbox;
    const q = init.query ? `?${new URLSearchParams(init.query)}` : "";
    const headers: Record<string, string> =
      plane === "api"
        ? { authorization: `Bearer ${this.#key}` }
        : { "x-agent37-key": this.#key };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const res = await this.#fetch(`${base}${path}${q}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
      method,
      signal: init.signal ?? this.#signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const parsed = parseErrorBody(
        res.status,
        text,
        `agent37 ${method} ${path}`
      );
      const retry = Number(res.headers.get("retry-after"));
      throw new Agent37ApiError(
        res.status,
        parsed.code,
        `agent37 ${method} ${path} -> ${res.status}${parsed.code ? ` ${parsed.code}` : ""}: ${parsed.message}`,
        {
          detail: parsed.detail,
          retryAfter: Number.isFinite(retry) && retry > 0 ? retry : undefined,
        }
      );
    }
    return {
      body: (text ? JSON.parse(text) : undefined) as T,
      status: res.status,
    };
  }

  async #call<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string>
  ): Promise<T> {
    return (await this.request<T>("api", method, path, body, { query })).body;
  }

  // ---- instances -----------------------------------------------------------

  /** `POST /v1/instances`: `201` once the instance is `running`. */
  createInstance(body: Agent37CreateInstance): Promise<Agent37Instance> {
    return this.#call("POST", "/instances", body);
  }

  getInstance(id: string): Promise<Agent37Instance> {
    return this.#call("GET", `/instances/${enc(id)}`);
  }

  /** `GET /v1/instances`: `{ data }`, newest first, no pagination. */
  async listInstances(): Promise<Agent37Instance[]> {
    const res = await this.#call<{ data?: Agent37Instance[] }>(
      "GET",
      "/instances"
    );
    return res?.data ?? [];
  }

  editInstance(
    id: string,
    body: Agent37EditInstance
  ): Promise<Agent37Instance> {
    return this.#call("PATCH", `/instances/${enc(id)}`, body);
  }

  deleteInstance(id: string): Promise<{ id: string; deleted: boolean }> {
    return this.#call("DELETE", `/instances/${enc(id)}`);
  }

  /** `stop` | `start` | `sleep` | `restart`: no body, `{ id, status }` ack. */
  lifecycle(
    id: string,
    action: "stop" | "start" | "sleep" | "restart"
  ): Promise<{ status: number; body: Agent37Ack }> {
    return this.request<Agent37Ack>(
      "api",
      "POST",
      `/instances/${enc(id)}/${action}`
    );
  }

  /** `201` running, or `202` still `provisioning` (poll `GET`). */
  forkInstance(
    id: string,
    body: Agent37ForkInstance
  ): Promise<{ status: number; body: Agent37Instance }> {
    return this.request<Agent37Instance>(
      "api",
      "POST",
      `/instances/${enc(id)}/fork`,
      body
    );
  }

  /** Save the instance's disk as a workspace template (disk only). */
  snapshotInstance(
    id: string,
    body: { name: string; description?: string }
  ): Promise<Agent37Template> {
    return this.#call("POST", `/instances/${enc(id)}/snapshot`, body);
  }

  signedUrl(
    id: string,
    body: { port: number; ttl_seconds?: number; embed?: boolean }
  ): Promise<Agent37SignedUrl> {
    return this.#call("POST", `/instances/${enc(id)}/signed-url`, body);
  }

  createPublicPort(
    id: string,
    body: { port: number; prefix?: string; label?: string }
  ): Promise<Agent37PublicPort> {
    return this.#call("POST", `/instances/${enc(id)}/public-ports`, body);
  }

  deletePublicPort(
    id: string,
    port: number
  ): Promise<{ port: number; deleted: boolean }> {
    return this.#call("DELETE", `/instances/${enc(id)}/public-ports/${port}`);
  }

  getMetrics(id: string, hours = 1): Promise<Agent37Metrics> {
    return this.#call("GET", `/instances/${enc(id)}/metrics`, undefined, {
      hours: String(hours),
    });
  }

  /**
   * `POST /v1/instances/{id}/exec` on `sandbox.agent37.app` (the instance's own
   * host). Buffered: answers once the command exits (≤ 900 s there).
   */
  async exec(
    id: string,
    body: Agent37ExecRequest & { background?: false },
    signal?: AbortSignal
  ): Promise<Agent37ExecResult>;
  async exec(
    id: string,
    body: Agent37ExecRequest & { background: true },
    signal?: AbortSignal
  ): Promise<Agent37BackgroundResult>;
  async exec(
    id: string,
    body: Agent37ExecRequest,
    signal?: AbortSignal
  ): Promise<Agent37ExecResult | Agent37BackgroundResult> {
    return (
      await this.request<Agent37ExecResult | Agent37BackgroundResult>(
        "sandbox",
        "POST",
        `/instances/${enc(id)}/exec`,
        body,
        { signal }
      )
    ).body;
  }

  // ---- account -------------------------------------------------------------

  getBilling(): Promise<Agent37Billing> {
    return this.#call("GET", "/billing");
  }

  // ---- templates -----------------------------------------------------------

  async listTemplates(): Promise<Agent37Template[]> {
    const res = await this.#call<{ data?: Agent37Template[] }>(
      "GET",
      "/templates"
    );
    return res?.data ?? [];
  }

  getTemplate(name: string): Promise<Agent37Template> {
    return this.#call("GET", `/templates/${enc(name)}`);
  }

  createTemplate(body: Agent37CreateTemplate): Promise<Agent37Template> {
    return this.#call("POST", "/templates", body);
  }

  deleteTemplate(name: string): Promise<{ name: string; deleted: boolean }> {
    return this.#call("DELETE", `/templates/${enc(name)}`);
  }

  createTemplateBuild(body: {
    name: string;
    size_bytes: number;
    default_port?: number;
    description?: string;
  }): Promise<Agent37TemplateBuild> {
    return this.#call("POST", "/template-builds", body);
  }

  startTemplateBuild(
    id: string,
    body?: {
      secrets?: Record<string, string>;
      registry_auth?: Record<string, { username: string; password: string }>;
    }
  ): Promise<Agent37TemplateBuild> {
    return this.#call("POST", `/template-builds/${enc(id)}/start`, body);
  }

  templateBuildLogs(id: string, offset: number): Promise<Agent37TemplateBuild> {
    return this.#call("GET", `/template-builds/${enc(id)}/logs`, undefined, {
      offset: String(offset),
    });
  }

  /** PUT the gzipped context to the presigned URL (no Agent37 key). */
  async uploadContext(url: string, body: Uint8Array): Promise<void> {
    const res = await this.#fetch(url, {
      body: body as BodyInit,
      headers: { "content-type": "application/gzip" },
      method: "PUT",
      signal: this.#signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Agent37ApiError(
        res.status,
        undefined,
        `agent37 build context upload -> ${res.status}: ${text.trim()}`
      );
    }
  }
}
