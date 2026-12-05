/**
 * A small typed `fetch` client for Styne's sandbox REST API at
 * `https://api.styne.ai` (the E2B-shaped routes: `/sandboxes`, `/volumes`,
 * `/snapshots`). Request and response shapes are transcribed from the API
 * reference and the OpenAPI document Styne publishes
 * (https://docs.styne.ai/openapi.json), plus the prose pages it links for
 * answers the document leaves to them (exec, files, fork, snapshots, volumes,
 * ports, network, metrics). Only the fields the adapter reads or writes are
 * typed; everything else rides along untyped in `raw`.
 *
 * Why not `styne-sdk`: the official TypeScript SDK targets the `/v1` API,
 * which has no volume routes, no `image` or `volumeMounts` on create, and the
 * SDK exposes no process signal, stdin, absolute timeout or metrics call.
 */

export const DEFAULT_API_URL = "https://api.styne.ai";
/** Header the Styne edge checks on token-gated ports (the E2B name). */
export const TRAFFIC_TOKEN_HEADER = "e2b-traffic-access-token";

/** `network` on create (https://docs.styne.ai/network). */
export interface StyneCreateNetwork {
  allowOut?: string[];
  denyOut?: string[];
  allowPublicTraffic?: boolean;
  maskRequestHost?: string;
}

export interface StyneVolumeMount {
  /** Volume name or `volumeID`. */
  name: string;
  path: string;
  readOnly?: boolean;
}

/** `POST /sandboxes` body (OpenAPI `sandboxes.create`). */
export interface StyneCreateSandbox {
  templateID?: string;
  snapshot?: string;
  size?: StyneSize;
  image?: string;
  /** Seconds the sandbox lives, 1 to 86 400 (default 300). */
  timeout?: number;
  /** Seconds without a call or connection before it sleeps, 0 to 3600. */
  idleTimeout?: number;
  lifecycle?: { onTimeout?: "kill" | "pause"; autoResume?: boolean };
  allow_internet_access?: boolean;
  network?: StyneCreateNetwork;
  metadata?: Record<string, string>;
  envVars?: Record<string, string>;
  vcpus?: number;
  memory_mib?: number;
  volumeMounts?: StyneVolumeMount[];
  region?: string;
  /** Container images only (https://docs.styne.ai/images). */
  imageOptions?: { waitSeconds?: number };
}

export type StyneSize = "small" | "default" | "large" | "xlarge";

/** The create answer; also what `connect`, `resume` and fork children return. */
export interface StyneCreated {
  sandboxID: string;
  templateID?: string;
  clientID?: string;
  envdVersion?: string;
  domain?: string;
  region?: string;
  class?: string;
  alias?: string;
  trafficAccessToken?: string;
  volumeMounts?: (StyneVolumeMount & { volumeID?: string })[];
  image?: Record<string, unknown>;
}

/** `GET /sandboxes/{id}` and each entry of `GET /sandboxes`. */
export interface StyneSandbox extends StyneCreated {
  startedAt: string;
  endAt: string;
  cpuCount: number;
  memoryMB: number;
  diskSizeMB: number;
  metadata: Record<string, string>;
  /** `running` or `paused`. */
  state: string;
}

/** The start line of `POST /sandboxes/{id}/exec` and `/commands`. */
export interface StyneCommand {
  cmd: string;
  args?: string[];
  envs?: Record<string, string>;
  cwd?: string;
  user?: string;
  timeoutMs?: number;
  /** Keep stdin open for `POST .../commands/{pid}/input`. */
  stdin?: boolean;
  /** `POST /commands` only: answer `202 { commandId, pid }` at once. */
  detached?: boolean;
}

/** One NDJSON line of an exec or command stream (https://docs.styne.ai/exec). */
export interface StyneFrame {
  started?: { pid: number };
  /** base64 */
  stdout?: string;
  /** base64 */
  stderr?: string;
  exit?: { exitCode?: number | null; signal?: number; timedOut?: boolean };
  error?: StyneErrorBody;
  gap?: Record<string, unknown>;
  cursor?: string;
}

export interface StyneDetached {
  commandId: string;
  pid: number;
}

export interface StynePort {
  port: number;
  public: boolean;
  url?: string;
}

export interface StyneSnapshot {
  snapshotID: string;
  names?: string[];
  name?: string;
  sandboxID?: string;
  templateID?: string;
  created?: string;
}

/** Each entry of `POST /sandboxes/{id}/fork`. */
export interface StyneForkEntry {
  sandbox?: StyneCreated;
  error?: { code: number; message: string };
}

export interface StyneVolume {
  volumeID: string;
  name: string;
  token?: string;
  sizeMB?: number;
  region?: string;
  state?: string;
  createdAt?: string;
  attachedTo?: string;
  mountPath?: string;
}

/** E2B's `SandboxMetric` (https://docs.styne.ai/observability). */
export interface StyneMetric {
  timestamp: string;
  timestampUnix?: number;
  cpuCount?: number;
  cpuUsedPct?: number;
  memUsed?: number;
  memTotal?: number;
  diskUsed?: number;
  diskTotal?: number;
}

/** `PUT /sandboxes/{id}/network` body. Fields left out reset to defaults. */
export interface StyneNetworkRules {
  allowInternetAccess: boolean;
  allowOut: string[];
  denyOut: string[];
}

/** The sandbox API error body (https://docs.styne.ai/errors). */
export interface StyneErrorBody {
  code?: number | string;
  error_code?: string;
  message?: string;
  origin?: string;
  request_id?: string;
  evidence?: Record<string, unknown>;
  /** The HTTP status, inside the `/v1` envelope. */
  status?: number;
  /** Plan and limit refusals name their rule here. */
  error?: string | Record<string, unknown>;
}

/** A non-2xx answer, or an `error` line of a stream. */
export class StyneApiError extends Error {
  readonly status: number;
  /** `error_code` (or the limit rule in `error`). */
  readonly code: string | undefined;
  readonly origin: string | undefined;
  readonly requestId: string | undefined;
  readonly retryAfter: number | undefined;

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    extra: { origin?: string; requestId?: string; retryAfter?: number } = {}
  ) {
    super(message);
    this.name = "StyneApiError";
    this.status = status;
    this.code = code;
    this.origin = extra.origin;
    this.requestId = extra.requestId;
    this.retryAfter = extra.retryAfter;
  }
}

/** Parse the sandbox API envelope, or the `/v1` `{ error: {...} }` one. */
export function parseErrorBody(text: string): {
  code?: string;
  message?: string;
  origin?: string;
  requestId?: string;
  status?: number;
} {
  try {
    const body = JSON.parse(text) as StyneErrorBody;
    return errorFields(body);
  } catch {
    return text.trim() ? { message: text.trim().slice(0, 500) } : {};
  }
}

export function errorFields(body: StyneErrorBody): {
  code?: string;
  message?: string;
  origin?: string;
  requestId?: string;
  status?: number;
} {
  if (body.error && typeof body.error === "object") {
    const inner = body.error as StyneErrorBody;
    return {
      code: typeof inner.code === "string" ? inner.code : inner.error_code,
      message: inner.message,
      origin: inner.origin,
      requestId: inner.request_id,
      status: typeof inner.status === "number" ? inner.status : undefined,
    };
  }
  return {
    code:
      body.error_code ??
      (typeof body.error === "string" ? body.error : undefined) ??
      (typeof body.code === "string" ? body.code : undefined),
    message: body.message,
    origin: body.origin,
    requestId: body.request_id,
    status: typeof body.code === "number" ? body.code : undefined,
  };
}

function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface StyneClientOptions {
  apiKey: string;
  fetch: typeof fetch;
  apiUrl?: string;
  signal?: AbortSignal;
}

const enc = encodeURIComponent;

export class StyneClient {
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  readonly #signal: AbortSignal | undefined;

  constructor(opts: StyneClientOptions) {
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#api = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.#signal = opts.signal;
  }

  /** Raw request; throws `StyneApiError` on a non-2xx answer. */
  async raw(
    method: string,
    path: string,
    init: {
      json?: unknown;
      body?: BodyInit;
      contentType?: string;
      query?: Record<string, string | undefined>;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {}
  ): Promise<Response> {
    const query = Object.entries(init.query ?? {}).filter(
      (e): e is [string, string] => e[1] !== undefined
    );
    const q = query.length > 0 ? `?${new URLSearchParams(query)}` : "";
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#key}`,
      ...init.headers,
    };
    let body: BodyInit | undefined = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers["content-type"] = "application/json";
    } else if (init.contentType) {
      headers["content-type"] = init.contentType;
    }
    const res = await this.#fetch(`${this.#api}${path}${q}`, {
      body,
      headers,
      method,
      signal: init.signal ?? this.#signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const parsed = parseErrorBody(text);
      throw new StyneApiError(
        res.status,
        parsed.code,
        `styne ${method} ${path} -> ${res.status}${parsed.code ? ` ${parsed.code}` : ""}${parsed.message ? `: ${parsed.message}` : ""}`,
        {
          origin: parsed.origin,
          requestId:
            parsed.requestId ?? res.headers.get("x-request-id") ?? undefined,
          retryAfter: retryAfterOf(res),
        }
      );
    }
    return res;
  }

  async #json<T>(
    method: string,
    path: string,
    json?: unknown,
    query?: Record<string, string | undefined>
  ): Promise<{ status: number; body: T; headers: Headers }> {
    const res = await this.raw(method, path, { json, query });
    const text = await res.text();
    return {
      body: (text ? JSON.parse(text) : undefined) as T,
      headers: res.headers,
      status: res.status,
    };
  }

  // ---- sandboxes -----------------------------------------------------------

  /**
   * `POST /sandboxes`: `201` with the create answer, or `202 image_building`
   * while a container image is prepared (repeat the same create).
   */
  async createSandbox(
    body: StyneCreateSandbox,
    idempotencyKey?: string
  ): Promise<{
    status: number;
    body: StyneCreated & StyneErrorBody;
    retryAfter?: number;
  }> {
    const res = await this.raw("POST", "/sandboxes", {
      headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
      json: body,
    });
    const text = await res.text();
    return {
      body: (text ? JSON.parse(text) : {}) as StyneCreated & StyneErrorBody,
      retryAfter: retryAfterOf(res),
      status: res.status,
    };
  }

  async getSandbox(id: string): Promise<StyneSandbox> {
    return (await this.#json<StyneSandbox>("GET", `/sandboxes/${enc(id)}`))
      .body;
  }

  /** `GET /sandboxes`: running only unless `state` names more. */
  async listSandboxes(q: {
    state?: string;
    metadata?: string;
    limit?: number;
  }): Promise<StyneSandbox[]> {
    const res = await this.#json<StyneSandbox[]>(
      "GET",
      "/sandboxes",
      undefined,
      {
        limit: q.limit === undefined ? undefined : String(q.limit),
        metadata: q.metadata,
        state: q.state,
      }
    );
    return Array.isArray(res.body) ? res.body : [];
  }

  async killSandbox(id: string): Promise<void> {
    await this.raw("DELETE", `/sandboxes/${enc(id)}`);
  }

  /** `POST /sandboxes/{id}/connect`: the create answer; resumes a paused one. */
  async connectSandbox(id: string): Promise<StyneCreated> {
    return (
      await this.#json<StyneCreated>(
        "POST",
        `/sandboxes/${enc(id)}/connect`,
        {}
      )
    ).body;
  }

  /** `204`. */
  async pauseSandbox(id: string, tier?: string): Promise<void> {
    await this.raw("POST", `/sandboxes/${enc(id)}/pause`, {
      json: tier === undefined ? {} : { tier },
    });
  }

  /** `201` with the create answer. */
  async resumeSandbox(id: string): Promise<StyneCreated | undefined> {
    return (
      await this.#json<StyneCreated>("POST", `/sandboxes/${enc(id)}/resume`, {})
    ).body;
  }

  /** `POST /sandboxes/{id}/timeout`: a new lifetime from now, `204`. */
  async setTimeout(id: string, seconds: number): Promise<void> {
    await this.raw("POST", `/sandboxes/${enc(id)}/timeout`, {
      json: { timeout: seconds },
    });
  }

  /** `PUT /sandboxes/{id}/network`: replaces every rule, `204`. */
  async setNetwork(id: string, rules: StyneNetworkRules): Promise<void> {
    await this.raw("PUT", `/sandboxes/${enc(id)}/network`, { json: rules });
  }

  async metrics(id: string): Promise<StyneMetric[]> {
    const res = await this.#json<StyneMetric[]>(
      "GET",
      `/sandboxes/${enc(id)}/metrics`
    );
    return Array.isArray(res.body) ? res.body : [];
  }

  async fork(
    id: string,
    body: { count: number; timeout?: number; metadata?: Record<string, string> }
  ): Promise<StyneForkEntry[]> {
    const res = await this.#json<StyneForkEntry[]>(
      "POST",
      `/sandboxes/${enc(id)}/fork`,
      body
    );
    return Array.isArray(res.body) ? res.body : [];
  }

  // ---- commands --------------------------------------------------------------

  /** `POST /sandboxes/{id}/exec`: an NDJSON stream of `StyneFrame`s. */
  exec(
    id: string,
    start: StyneCommand,
    signal?: AbortSignal
  ): Promise<Response> {
    return this.raw("POST", `/sandboxes/${enc(id)}/exec`, {
      json: start,
      signal,
    });
  }

  /** `POST /sandboxes/{id}/commands` with `detached: true`: `202`. */
  async startDetached(id: string, start: StyneCommand): Promise<StyneDetached> {
    return (
      await this.#json<StyneDetached>(
        "POST",
        `/sandboxes/${enc(id)}/commands`,
        {
          ...start,
          detached: true,
        }
      )
    ).body;
  }

  /** `GET .../commands/{pid}/stream`: replay of kept output, then live. */
  streamCommand(
    id: string,
    pid: string,
    cursor?: string,
    signal?: AbortSignal
  ): Promise<Response> {
    return this.raw(
      "GET",
      `/sandboxes/${enc(id)}/commands/${enc(pid)}/stream`,
      {
        query: { cursor },
        signal,
      }
    );
  }

  /** `DELETE .../commands/{pid}?signal=`: `15` (TERM) or `9` (KILL). */
  async signalCommand(
    id: string,
    pid: string,
    signal: "15" | "9"
  ): Promise<void> {
    await this.raw("DELETE", `/sandboxes/${enc(id)}/commands/${enc(pid)}`, {
      query: { signal },
    });
  }

  /** `POST .../commands/{pid}/input`: text to stdin, `eof` closes it. */
  async commandInput(
    id: string,
    pid: string,
    body: { data?: string; eof?: boolean }
  ): Promise<void> {
    await this.raw("POST", `/sandboxes/${enc(id)}/commands/${enc(pid)}/input`, {
      json: body,
    });
  }

  // ---- files -------------------------------------------------------------------

  readFile(id: string, path: string): Promise<Response> {
    return this.raw("GET", `/sandboxes/${enc(id)}/files`, { query: { path } });
  }

  /** Creates missing folders. */
  async writeFile(id: string, path: string, data: Uint8Array): Promise<void> {
    await this.raw("PUT", `/sandboxes/${enc(id)}/files`, {
      body: data as BodyInit,
      contentType: "application/octet-stream",
      query: { path },
    });
  }

  /** A file or a folder; `204`. */
  async deleteFile(id: string, path: string): Promise<void> {
    await this.raw("DELETE", `/sandboxes/${enc(id)}/files`, {
      query: { path },
    });
  }

  // ---- ports -----------------------------------------------------------------------

  async exposePort(id: string, port: number, pub: boolean): Promise<StynePort> {
    return (
      await this.#json<StynePort>("POST", `/sandboxes/${enc(id)}/ports`, {
        port,
        public: pub,
      })
    ).body;
  }

  async listPorts(id: string): Promise<StynePort[]> {
    const res = await this.#json<StynePort[]>(
      "GET",
      `/sandboxes/${enc(id)}/ports`
    );
    return Array.isArray(res.body) ? res.body : [];
  }

  /** `204`, also for a port that was not exposed. */
  async hidePort(id: string, port: number): Promise<void> {
    await this.raw("DELETE", `/sandboxes/${enc(id)}/ports/${port}`);
  }

  // ---- snapshots -------------------------------------------------------------------

  async saveSnapshot(id: string, name?: string): Promise<StyneSnapshot> {
    return (
      await this.#json<StyneSnapshot>(
        "POST",
        `/sandboxes/${enc(id)}/snapshots`,
        name === undefined ? {} : { name }
      )
    ).body;
  }

  async deleteSnapshot(name: string): Promise<void> {
    await this.raw("DELETE", `/snapshots/${enc(name)}`);
  }

  /** `POST /sandboxes/{id}/rewind` (Pro and Scale plans). */
  async rewind(id: string, checkpoint: string): Promise<void> {
    await this.raw("POST", `/sandboxes/${enc(id)}/rewind`, {
      json: { checkpoint },
    });
  }

  // ---- volumes ---------------------------------------------------------------------

  async createVolume(body: {
    name: string;
    sizeMB?: number;
    region?: string;
  }): Promise<StyneVolume> {
    return (await this.#json<StyneVolume>("POST", "/volumes", body)).body;
  }

  async listVolumes(): Promise<StyneVolume[]> {
    const res = await this.#json<StyneVolume[]>("GET", "/volumes");
    return Array.isArray(res.body) ? res.body : [];
  }

  async getVolume(idOrName: string): Promise<StyneVolume> {
    return (await this.#json<StyneVolume>("GET", `/volumes/${enc(idOrName)}`))
      .body;
  }

  async deleteVolume(idOrName: string): Promise<void> {
    await this.raw("DELETE", `/volumes/${enc(idOrName)}`);
  }
}

/**
 * Parse an NDJSON body line by line.
 *
 * @yields {T} Each JSON line, parsed.
 */
export async function* ndjson<T>(
  body: ReadableStream<Uint8Array> | null
): AsyncGenerator<T> {
  if (!body) {
    return;
  }
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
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
          yield JSON.parse(line) as T;
        }
        nl = buf.indexOf("\n");
      }
    }
    buf += dec.decode();
    if (buf.trim()) {
      yield JSON.parse(buf.trim()) as T;
    }
  } finally {
    await reader.cancel().catch(() => {
      /* already closed */
    });
  }
}
