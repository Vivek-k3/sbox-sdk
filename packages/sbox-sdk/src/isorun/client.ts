/**
 * A small typed `fetch` client for Isorun's REST API
 * (https://docs.isorun.ai/api-reference). The base URL is the runner of the
 * region your API key belongs to: `isorun_live_us_...` resolves to
 * `https://run-us.isorun.ai` (https://docs.isorun.ai/getting-started/authentication).
 *
 * Request and response shapes come from the API reference and the official
 * TypeScript SDK (`isorun` on npm, source at https://github.com/isorun/sdk,
 * `src/index.ts` and its tests). Only the fields the adapter reads or writes
 * are typed; everything else rides along untyped in `raw`.
 *
 * Why not the `isorun` package: it needs Node >= 22.19 and `undici`, while
 * sbox-sdk supports Node 20 and fetch-only runtimes. Its `readFile()` also
 * decodes downloads as UTF-8, so binary files would not round-trip.
 */

import { SandboxError } from "../adapter/index.js";

/** `POST /v1/runs` body. */
export interface IsorunCreateRun {
  image?: string;
  vcpus?: number;
  mem_mib?: number;
  disk_mib?: number;
  /** Idle seconds before Isorun destroys the sandbox (default 300). */
  timeout?: number;
  network?: { allow?: string[]; deny?: string[] };
  /** Mutually exclusive with `network`. */
  network_profile?: string;
  /** Service short name (`openai`, `anthropic`, ...) -> key, held on the host. */
  credentials?: Record<string, string>;
}

/** A sandbox record: the create answer, `GET /v1/runs/{id}`, list entries, fork children. */
export interface IsorunRun {
  id: string;
  /** `running`, `hibernated` or `destroyed` (https://docs.isorun.ai/sandboxes/lifecycle). */
  status?: string;
  image?: string;
  region?: string;
  vcpus?: number;
  mem_mib?: number;
  disk_mib?: number;
  create_ms?: number;
  created_at?: string;
}

/** `POST /v1/runs/{id}/exec` answer. */
export interface IsorunExecResult {
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

/** `POST /v1/runs/{id}/snapshot` answer. */
export interface IsorunSnapshotCreated {
  snapshot_id: string;
  run_id?: string;
  size_bytes?: number;
  created_at?: string;
}

/** Each entry of `GET /v1/snapshots`. */
export interface IsorunSnapshot {
  id: string;
  run_id?: string;
  size_bytes?: number;
  created_at?: string;
}

/** `DELETE /v1/runs/{id}` answer: measured usage. */
export interface IsorunDestroyed {
  status?: string;
  cpu_ms?: number;
  mem_peak_bytes?: number;
  uptime_ms?: number;
  cost_cents?: number;
}

/** A non-2xx answer. Isorun error bodies are `{ "error": "..." }`. */
export class IsorunApiError extends Error {
  readonly status: number;
  readonly body: string;
  /** Seconds from a `Retry-After` header, when sent. */
  readonly retryAfter: number | undefined;

  constructor(status: number, message: string, body = "", retryAfter?: number) {
    super(message);
    this.name = "IsorunApiError";
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

/** The `error` field of an error body, else the first 200 bytes of it. */
export function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
    if (typeof parsed.message === "string") {
      return parsed.message;
    }
  } catch {
    /* not JSON */
  }
  return body.trim().slice(0, 200);
}

/**
 * The runner URL for an API key: `isorun_live_<region>_...` ->
 * `https://run-<region>.isorun.ai`. `undefined` when the key carries no region.
 */
export function apiUrlFromKey(apiKey: string): string | undefined {
  const parts = apiKey.split("_");
  if (parts.length >= 4 && parts[0] === "isorun" && parts[1] === "live") {
    const region = parts[2];
    if (region && /^[a-z0-9-]+$/.test(region)) {
      return `https://run-${region}.isorun.ai`;
    }
  }
  return undefined;
}

/** The region segment of an API key (`us`, `eu`), if any. */
export function regionFromKey(apiKey: string): string | undefined {
  const url = apiUrlFromKey(apiKey);
  return url ? apiKey.split("_")[2] : undefined;
}

function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export interface IsorunClientOptions {
  apiKey: string;
  apiUrl: string;
  fetch: typeof fetch;
  signal?: AbortSignal;
}

const enc = encodeURIComponent;

function badProxy(message: string): SandboxError {
  return new SandboxError("Validation", message, {
    provider: "isorun",
    retryable: false,
  });
}

/** Any C0 control character or DEL (code points 0-31 and 127). */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.codePointAt(i) ?? 0;
    if (c < 32 || c === 127) {
      return true;
    }
  }
  return false;
}

/** A sandbox id as exactly one path segment: never empty, `.` or `..`. */
function idSegment(id: string): string {
  if (typeof id !== "string" || id === "" || id === "." || id === "..") {
    throw badProxy(`invalid sandbox id: ${JSON.stringify(id)}`);
  }
  return enc(id);
}

/** A TCP port: an integer from 1 to 65535. */
function portSegment(port: number): string {
  if (!(Number.isInteger(port) && port >= 1 && port <= 65_535)) {
    throw badProxy(`invalid port: ${JSON.stringify(port)}`);
  }
  return String(port);
}

/**
 * The path part of a proxied request, checked so it can only address the
 * selected port: the proxy request carries the account's API key, so a path
 * that resolved to another runner route (another sandbox's DELETE, say) would
 * send the key there. Rejected: absolute and protocol-relative URLs,
 * backslashes, fragments, control characters (the URL parser drops tabs and
 * newlines, which could join `.` and `.` into `..`), malformed
 * percent-encoding, and any segment that is or decodes to `.`, `..` or
 * contains a slash. A query string is passed through unchanged.
 */
function proxyPath(path: string): string {
  if (typeof path !== "string") {
    throw badProxy("proxy path must be a string");
  }
  if (
    /^[a-z][a-z0-9+.-]*:/i.test(path) ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("#") ||
    hasControlChar(path)
  ) {
    throw badProxy(
      `proxy path must be a path on the port: ${JSON.stringify(path)}`
    );
  }
  const q = path.indexOf("?");
  const pathname = q === -1 ? path : path.slice(0, q);
  const query = q === -1 ? "" : path.slice(q);
  const rel = pathname.startsWith("/") ? pathname : `/${pathname}`;
  for (const segment of rel.split("/").slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw badProxy(
        `malformed percent-encoding in proxy path: ${JSON.stringify(path)}`
      );
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      throw badProxy(
        `proxy path must stay inside the port: ${JSON.stringify(path)}`
      );
    }
  }
  return `${rel}${query}`;
}

export class IsorunClient {
  readonly apiUrl: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #signal: AbortSignal | undefined;

  constructor(opts: IsorunClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, "");
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch;
    this.#signal = opts.signal;
  }

  /** The `Authorization` header every `/v1` route needs. */
  get authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.#key}` };
  }

  /** Raw request; throws `IsorunApiError` on a non-2xx answer. */
  async raw(
    method: string,
    path: string,
    init: {
      json?: unknown;
      body?: BodyInit;
      contentType?: string;
      signal?: AbortSignal;
    } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = { ...this.authHeaders };
    let body: BodyInit | undefined = init.body;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers["content-type"] = "application/json";
    } else if (init.contentType) {
      headers["content-type"] = init.contentType;
    }
    const res = await this.#fetch(`${this.apiUrl}${path}`, {
      body,
      headers,
      method,
      signal: init.signal ?? this.#signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const detail = errorText(text);
      throw new IsorunApiError(
        res.status,
        `isorun ${method} ${path.split("?")[0]} -> ${res.status}${detail ? `: ${detail}` : ""}`,
        text,
        retryAfterOf(res)
      );
    }
    return res;
  }

  async #json<T>(
    method: string,
    path: string,
    json?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const res = await this.raw(method, path, { json, signal });
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  // ---- sandboxes ------------------------------------------------------------

  createRun(body: IsorunCreateRun): Promise<IsorunRun> {
    return this.#json<IsorunRun>("POST", "/v1/runs", body);
  }

  getRun(id: string): Promise<IsorunRun> {
    return this.#json<IsorunRun>("GET", `/v1/runs/${enc(id)}`);
  }

  /** Active sandboxes. The answer is an array or `{ runs: [...] }`. */
  async listRuns(): Promise<IsorunRun[]> {
    const res = await this.#json<IsorunRun[] | { runs?: IsorunRun[] }>(
      "GET",
      "/v1/runs"
    );
    return Array.isArray(res) ? res : (res.runs ?? []);
  }

  destroyRun(id: string): Promise<IsorunDestroyed> {
    return this.#json<IsorunDestroyed>("DELETE", `/v1/runs/${enc(id)}`);
  }

  /** `PATCH /v1/runs/{id}`: reset the auto-destroy timer to `seconds`. */
  async setTimeout(id: string, seconds: number): Promise<void> {
    await this.#json("PATCH", `/v1/runs/${enc(id)}`, { timeout: seconds });
  }

  async hibernate(id: string): Promise<void> {
    await this.#json("POST", `/v1/runs/${enc(id)}/hibernate`);
  }

  async resume(id: string): Promise<void> {
    await this.#json("POST", `/v1/runs/${enc(id)}/resume`);
  }

  /** `POST /v1/runs/{id}/fork`: `{ forks: [...] }`. */
  async fork(id: string, count: number): Promise<IsorunRun[]> {
    const res = await this.#json<{ forks?: IsorunRun[] }>(
      "POST",
      `/v1/runs/${enc(id)}/fork`,
      { count }
    );
    return res.forks ?? [];
  }

  // ---- exec -----------------------------------------------------------------

  /** `POST /v1/runs/{id}/exec`: runs `sh -c command`, buffered. */
  exec(
    id: string,
    command: string,
    timeoutSec: number,
    signal?: AbortSignal
  ): Promise<IsorunExecResult> {
    return this.#json<IsorunExecResult>(
      "POST",
      `/v1/runs/${enc(id)}/exec`,
      { command, timeout: timeoutSec },
      signal
    );
  }

  // ---- files ----------------------------------------------------------------

  async uploadFile(id: string, path: string, data: Uint8Array): Promise<void> {
    await this.raw(
      "POST",
      `/v1/runs/${enc(id)}/files/upload?path=${enc(path)}`,
      {
        body: data as BodyInit,
        contentType: "application/octet-stream",
      }
    );
  }

  downloadFile(id: string, path: string): Promise<Response> {
    return this.raw(
      "GET",
      `/v1/runs/${enc(id)}/files/download?path=${enc(path)}`
    );
  }

  // ---- snapshots ------------------------------------------------------------

  snapshot(id: string): Promise<IsorunSnapshotCreated> {
    return this.#json<IsorunSnapshotCreated>(
      "POST",
      `/v1/runs/${enc(id)}/snapshot`
    );
  }

  /** `POST /v1/runs/restore`: a NEW sandbox from the snapshot. */
  restore(snapshotId: string): Promise<IsorunRun> {
    return this.#json<IsorunRun>("POST", "/v1/runs/restore", {
      snapshot_id: snapshotId,
    });
  }

  async listSnapshots(): Promise<IsorunSnapshot[]> {
    const res = await this.#json<{ snapshots?: IsorunSnapshot[] }>(
      "GET",
      "/v1/snapshots"
    );
    return res.snapshots ?? [];
  }

  async deleteSnapshot(id: string): Promise<void> {
    await this.#json("DELETE", `/v1/snapshots/${enc(id)}`);
  }

  // ---- ports ----------------------------------------------------------------

  /**
   * `<apiUrl>/v1/runs/<id>/proxy/<port><path>`; needs the bearer header, so
   * the result is checked to stay on the runner, under this sandbox's port,
   * before anyone sends the key to it. Throws `Validation` otherwise.
   */
  proxyUrl(id: string, port: number, path = "/"): string {
    const prefix = `/v1/runs/${idSegment(id)}/proxy/${portSegment(port)}`;
    const base = new URL(this.apiUrl);
    const url = new URL(`${this.apiUrl}${prefix}${proxyPath(path)}`);
    const root = new URL(`${this.apiUrl}${prefix}/`).pathname;
    if (
      url.origin !== base.origin ||
      !(url.pathname === root.slice(0, -1) || url.pathname.startsWith(root))
    ) {
      throw badProxy(
        `proxy URL escapes the sandbox port: ${JSON.stringify(path)}`
      );
    }
    return url.href;
  }
}
