/**
 * `sbox-sdk/isorun`: adapter for Isorun (https://isorun.ai): Linux microVMs
 * with their own kernel, booted from any OCI image.
 *
 * The adapter speaks Isorun's REST API (https://docs.isorun.ai/api-reference)
 * through the small typed client in `./client.ts`: plain `fetch`, no peer
 * dependency. The runner URL comes from the region in the API key
 * (`isorun_live_us_...` -> `https://run-us.isorun.ai`).
 *
 * - exec is `POST /v1/runs/{id}/exec`: one buffered request with a real exit
 *   code and separate stdout and stderr. The API has no cwd, env or user per
 *   command, so the core bakes cwd and env into the command.
 * - files go through `/files/upload` and `/files/download` as raw bytes.
 * - `pause()` hibernates (filesystem, memory and processes kept, same id).
 * - `snapshot()` saves the sandbox; `client.create({ fromSnapshot })` boots a
 *   new one from it. `fork()` clones a running sandbox, memory included.
 * - Ports are reached through the runner's proxy at
 *   `<apiUrl>/v1/runs/<id>/proxy/<port>/`, which needs your API key as a
 *   bearer header.
 * - Egress rules (`network`) are set at create only.
 * - Isorun sandboxes have no names, labels or create-time env. `metadata` is
 *   not stored, and `spec.env` is written to a file in the sandbox that every
 *   command sources.
 */
import {
  AsyncQueue,
  assertEnvKeys,
  defineProvider,
  NotSupportedError,
  SandboxError,
  shellQuote,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  EgressPolicy,
  FileBody,
  ListFilter,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  SandboxErrorCode,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
} from "../adapter/index.js";
import {
  apiUrlFromKey,
  IsorunApiError,
  IsorunClient,
  regionFromKey,
} from "./client.js";
import type {
  IsorunCreateRun,
  IsorunRun,
  IsorunSnapshot,
  IsorunSnapshotCreated,
} from "./client.js";

export {
  apiUrlFromKey,
  IsorunApiError,
  IsorunClient,
  regionFromKey,
} from "./client.js";
export type * from "./client.js";

export interface IsorunOptions {
  /** API key. Default: `process.env.ISORUN_API_KEY`. */
  apiKey?: string;
  /**
   * Runner URL. Default: `process.env.ISORUN_API_URL`, else derived from the
   * key's region (`isorun_live_us_...` -> `https://run-us.isorun.ai`).
   */
  apiUrl?: string;
  /** OCI image when `spec.template` is unset. Default `node:22-slim`. */
  image?: string;
  /**
   * Credentials Isorun's host proxy injects into outbound requests, keyed by
   * service (`openai`, `anthropic`, `google`, `github`, `huggingface`). The
   * sandbox only sees placeholder values.
   * https://docs.isorun.ai/security/credential-injection
   */
  credentials?: Record<string, string>;
  /**
   * Server-side limit for commands run without `timeoutMs`. Isorun's own
   * default is 30 s, so the adapter always sends one. Default 10 min.
   */
  execTimeoutMs?: number;
  /** Override the transport (testing). Defaults to the client's fetch. */
  fetch?: typeof fetch;
}

export const ISORUN_CAPS = {
  background: "unsupported", // exec is one buffered request; no process ids
  codeInterpreter: "unsupported",
  egressControl: "unsupported", // allow/deny lists are set at create only
  exposePort: "native", // runner proxy, any port
  filesUpload: "native", // raw bytes to /files/upload
  filesWatch: "unsupported",
  fork: "native", // filesystem + memory
  gpu: "unsupported",
  killProcess: "unsupported",
  list: "native", // GET /v1/runs (no labels, so no metadata filter)
  metrics: "unsupported", // only account-level usage is documented
  pause: "native", // hibernate: filesystem, memory and processes kept
  privatePreview: "native", // every proxy URL needs the API key header
  proxiedFetch: "native",
  pty: "unsupported", // the /terminal WebSocket protocol is not documented
  region: "unsupported", // fixed by the API key
  secretsVault: "unsupported",
  setTimeout: "native", // PATCH /v1/runs/{id} resets the auto-destroy timer
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "unsupported", // the core pipes buffered stdin into the command
  stop: "unsupported", // use pause
  streaming: "unsupported", // see the docs page: the SSE exit frame is not specified
  templateBuild: "unsupported", // pass any pinned OCI image as `template`
  volumes: "unsupported", // persistent disks are not in the REST reference yet
} as const satisfies CapabilityMap;

export type IsorunCaps = typeof ISORUN_CAPS;

const ISORUN_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  idempotency: "none",
  limits: { idleTimeoutStepMs: 1000, minIdleTimeoutMs: 1000 },
  perCommandEnvCwd: false,
  preservesDiskOnStop: false,
  preservesMemoryOnPause: true,
  // The proxy needs an `Authorization` header, which a browser can't send.
  previewBrowserAuth: false,
  previewModel: "tunnel",
  resumeChangesId: false,
  specSupport: {
    diskMB: "exact",
    gpu: "rejected",
    idleTimeoutMs: "approximate", // whole seconds
    maxAgeMs: "rejected", // Isorun's timer is an idle timer
    memoryMB: "exact",
    shmMB: "rejected",
    vcpus: "exact",
  },
};

const P = "isorun";
const ENV_KEY = "ISORUN_API_KEY";
const ENV_URL = "ISORUN_API_URL";
export const DEFAULT_IMAGE = "node:22-slim";
/** Where `spec.env` is kept inside the sandbox; every command sources it. */
export const ENV_FILE = "/tmp/.sbox-env.sh";
/** Prepended to commands of a sandbox that may have an env file. */
export const ENV_PREFIX = `[ -r ${ENV_FILE} ] && . ${ENV_FILE}; `;
const DEFAULT_EXEC_TIMEOUT_MS = 10 * 60_000;
const FLOATING_TAGS = new Set(["latest", "lts", "stable"]);

function fail(code: SandboxErrorCode, message: string): SandboxError {
  return new SandboxError(code, message, { provider: P, retryable: false });
}

function envVar(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

const seconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

// ---------------------------------------------------------------------------
// states + errors
// ---------------------------------------------------------------------------

/** Map an Isorun run `status` to a `SandboxState`. */
export function mapIsorunStatus(status: string | undefined): SandboxState {
  switch (status) {
    case "running": {
      return "running";
    }
    case "hibernated": {
      return "paused";
    }
    case "destroyed": {
      return "destroyed";
    }
    default: {
      return "unknown";
    }
  }
}

function byStatus(
  status: number
): { code: SandboxErrorCode; retryable?: boolean } | undefined {
  if (status === 401 || status === 403) {
    return { code: "Unauthorized" };
  }
  if (status === 404 || status === 410) {
    return { code: "NotFound" };
  }
  if (status === 409) {
    return { code: "Conflict" };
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
  if (status === 400 || status === 413 || status === 422) {
    return { code: "Validation" };
  }
  if (status >= 500) {
    return { code: "Provider", retryable: true };
  }
  return undefined;
}

/** Normalize Isorun API errors by HTTP status. */
export function mapIsorunError(e: unknown): SandboxError | undefined {
  if (e instanceof SandboxError) {
    return e;
  }
  if (!(e instanceof IsorunApiError)) {
    return undefined;
  }
  const rule = byStatus(e.status);
  if (!rule) {
    return undefined;
  }
  return new SandboxError(rule.code, e.message, {
    cause: e,
    provider: P,
    status: e.status,
    ...(rule.retryable === undefined ? {} : { retryable: rule.retryable }),
    ...(e.retryAfter === undefined
      ? {}
      : { retryAfterMs: e.retryAfter * 1000 }),
  });
}

function wrap(e: unknown): SandboxError {
  return mapIsorunError(e) ?? SandboxError.wrap(e, P);
}

function isStatus(e: unknown, ...statuses: number[]): boolean {
  return e instanceof IsorunApiError && statuses.includes(e.status);
}

// ---------------------------------------------------------------------------
// spec mapping (exported for tests)
// ---------------------------------------------------------------------------

/** Throw on `latest`, `lts` and `stable` tags, which Isorun rejects. */
export function assertPinnedImage(image: string): void {
  if (image.includes("@")) {
    return; // digest
  }
  const last = image.slice(image.lastIndexOf("/") + 1);
  const colon = last.lastIndexOf(":");
  const tag = colon === -1 ? undefined : last.slice(colon + 1);
  if (tag && FLOATING_TAGS.has(tag)) {
    throw fail(
      "Validation",
      `Isorun rejects the floating tag "${tag}" (${image}); pin a version tag or a digest`
    );
  }
}

function destinations(
  rule: { domains?: string[]; cidrs?: string[] } | undefined
): string[] {
  return [...(rule?.domains ?? []), ...(rule?.cidrs ?? [])];
}

/**
 * `EgressPolicy` -> the create fields (`network` or `network_profile`), after
 * https://docs.isorun.ai/security/network-filtering and
 * https://docs.isorun.ai/security/network-profiles.
 */
export function toCreateNetwork(
  policy: EgressPolicy
): Pick<IsorunCreateRun, "network" | "network_profile"> {
  if (policy.inject?.length) {
    throw fail(
      "Validation",
      "Isorun has no egress header injection; pass isorun({ credentials }) for its per-service credential proxy"
    );
  }
  const deny = destinations(policy.deny);
  if (policy.mode === "block-all") {
    return { network_profile: "locked-down" };
  }
  if (policy.mode === "allow-list") {
    const allow = destinations(policy);
    if (allow.length === 0) {
      return { network_profile: "locked-down" };
    }
    return { network: { allow, deny: ["0.0.0.0/0", ...deny] } };
  }
  return deny.length > 0 ? { network: { deny } } : {};
}

/** `export K='v'` lines for the env file. */
export function envFileContent(env: Record<string, string>): string {
  assertEnvKeys(env);
  return Object.entries(env)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}\n`)
    .join("");
}

/** The fields of `spec` that `POST /v1/runs` carries. */
export function createBody(
  spec: ResolvedSandboxSpec,
  defaults: { image: string; credentials?: Record<string, string> }
): IsorunCreateRun {
  const r = spec.resources;
  const image = spec.template ?? defaults.image;
  assertPinnedImage(image);
  return {
    image,
    ...(r?.vcpus === undefined ? {} : { vcpus: r.vcpus }),
    ...(r?.memoryMB === undefined ? {} : { mem_mib: r.memoryMB }),
    ...(r?.diskMB === undefined ? {} : { disk_mib: r.diskMB }),
    ...(spec.lifecycle?.idleTimeoutMs === undefined
      ? {}
      : { timeout: seconds(spec.lifecycle.idleTimeoutMs) }),
    ...(spec.network ? toCreateNetwork(spec.network) : {}),
    ...(defaults.credentials && Object.keys(defaults.credentials).length > 0
      ? { credentials: defaults.credentials }
      : {}),
  };
}

/** Reject what Isorun can't honor, before any request. Returns the env to persist. */
export function checkSpec(
  spec: ResolvedSandboxSpec,
  keyRegion: string | undefined
): Record<string, string> {
  if (spec.name) {
    throw fail(
      "Validation",
      "Isorun sandboxes have no names; keep the id from create() and use client.connect(id)"
    );
  }
  if (spec.template && spec.fromSnapshot) {
    throw fail("Validation", "pass either template or fromSnapshot");
  }
  if (spec.volumes?.length) {
    throw fail(
      "Validation",
      "the Isorun adapter has no volumes: persistent disks are not in Isorun's REST reference yet"
    );
  }
  const r = spec.resources;
  if (r?.gpu || r?.gpuCount) {
    throw fail("Validation", "Isorun sandboxes have no GPUs");
  }
  if (r?.shmMB !== undefined) {
    throw fail("Validation", "Isorun has no /dev/shm size setting");
  }
  const lc = spec.lifecycle;
  if (lc?.maxAgeMs !== undefined || spec.ttlMs !== undefined) {
    throw fail(
      "Validation",
      "Isorun has no wall-clock limit; use lifecycle.idleTimeoutMs (its auto-destroy idle timer)"
    );
  }
  if (lc?.onIdle !== undefined && lc.onIdle !== "destroy") {
    throw fail(
      "Validation",
      `Isorun destroys an idle sandbox; lifecycle.onIdle "${lc.onIdle}" is not available (call pause() yourself)`
    );
  }
  if (lc?.autoResume) {
    throw fail(
      "Validation",
      "Isorun has no auto-resume; call resume() on a paused sandbox"
    );
  }
  if (spec.region && keyRegion && spec.region !== keyRegion) {
    throw fail(
      "Validation",
      `an Isorun API key is bound to one region (this key: ${keyRegion}, asked: ${spec.region}); use a key from that region's organization`
    );
  }
  if (spec.fromSnapshot) {
    if (r && Object.values(r).some((v) => v !== undefined)) {
      throw fail(
        "Validation",
        "a sandbox restored from an Isorun snapshot keeps the snapshot's size; drop resources"
      );
    }
    if (spec.network) {
      throw fail(
        "Validation",
        "Isorun's restore takes no network policy; it keeps the snapshot's"
      );
    }
  }
  const env: Record<string, string> = { ...spec.env };
  for (const s of spec.secrets ?? []) {
    if ((s.mode ?? "env") !== "env") {
      throw fail(
        "Validation",
        `secret '${s.name}': use isorun({ credentials }) for Isorun's credential proxy`
      );
    }
    if (s.value === undefined) {
      throw fail(
        "Validation",
        `secret '${s.name}': Isorun has no secret store; pass \`value\``
      );
    }
    env[s.envVar ?? s.name] = s.value;
  }
  assertEnvKeys(env);
  return env;
}

function toInfo(run: IsorunRun): SandboxInfo {
  const created = run.created_at ? new Date(run.created_at) : undefined;
  return {
    ...(created && !Number.isNaN(created.getTime())
      ? { createdAt: created }
      : {}),
    id: run.id,
    // Isorun sandboxes have no labels: metadata is not stored.
    metadata: {},
    provider: P,
    raw: run,
    state: mapIsorunStatus(run.status),
  };
}

function snapshotRef(
  s: IsorunSnapshotCreated | IsorunSnapshot,
  id: string
): SnapshotRef {
  const created = s.created_at ? new Date(s.created_at) : undefined;
  return {
    ...(created && !Number.isNaN(created.getTime())
      ? { createdAt: created }
      : {}),
    id,
    provider: P,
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
  return new Uint8Array(await new Response(body as BodyInit).arrayBuffer());
}

// ---------------------------------------------------------------------------
// provider
// ---------------------------------------------------------------------------

/** What the adapter keeps about one sandbox; `raw` on the handle. */
export interface IsorunRaw {
  id: string;
  /** The last sandbox record Isorun answered. */
  run: IsorunRun;
  /** Runner base URL. */
  apiUrl: string;
}

/** Whether a sandbox has an env file: known from create, unknown after connect. */
type EnvState = "none" | "file" | "unknown";

const factory = defineProvider<
  IsorunCaps,
  IsorunRaw,
  IsorunOptions | undefined
>((opts = {}) => {
  const execTimeoutMs = opts.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const image = opts.image ?? DEFAULT_IMAGE;

  const apiKey = (): string => {
    const key = opts.apiKey ?? envVar(ENV_KEY);
    if (!key) {
      throw new SandboxError(
        "Unauthorized",
        `isorun needs an API key: pass { apiKey } or set ${ENV_KEY}`,
        { provider: P, retryable: false }
      );
    }
    return key;
  };

  const apiUrl = (key: string): string => {
    const url = opts.apiUrl ?? envVar(ENV_URL) ?? apiUrlFromKey(key);
    if (!url) {
      throw fail(
        "Validation",
        `can't derive the Isorun runner URL: the API key carries no region (expected isorun_live_<region>_...); pass { apiUrl } or set ${ENV_URL}`
      );
    }
    return url.startsWith("http") ? url : `https://${url}`;
  };

  const keyRegion = (): string | undefined => {
    const key = opts.apiKey ?? envVar(ENV_KEY);
    return key ? regionFromKey(key) : undefined;
  };

  const client = (ctx: CallContext): IsorunClient => {
    const key = apiKey();
    return new IsorunClient({
      apiKey: key,
      apiUrl: apiUrl(key),
      fetch: opts.fetch ?? ctx.fetch,
      signal: ctx.signal,
    });
  };

  const writeEnv = async (
    ctx: CallContext,
    id: string,
    env: Record<string, string>
  ): Promise<void> => {
    await client(ctx).uploadFile(
      id,
      ENV_FILE,
      new TextEncoder().encode(envFileContent(env))
    );
  };

  // ---- handle --------------------------------------------------------------

  const makeHandle = (
    run: IsorunRun,
    envState: EnvState,
    ctx: CallContext
  ): DriverHandle<IsorunRaw> => {
    const { id } = run;
    const raw: IsorunRaw = { apiUrl: client(ctx).apiUrl, id, run };

    const command = (cmd: string): string =>
      envState === "none" ? cmd : `${ENV_PREFIX}${cmd}`;

    /** `NotFound` when `path` does not exist, else `error` as is. */
    const missingOr = async (
      path: string,
      failure: unknown,
      c: CallContext
    ): Promise<unknown> => {
      if (isStatus(failure, 404)) {
        return fail("NotFound", `no such file: ${path}`);
      }
      if (
        !(failure instanceof IsorunApiError) ||
        isStatus(failure, 401, 403, 429)
      ) {
        return failure;
      }
      // Isorun doesn't document the download error for a missing file.
      let missing = false;
      try {
        const probe = await client(c).exec(
          id,
          `test -e ${shellQuote(path)}`,
          30
        );
        missing = probe.exit_code !== 0;
      } catch {
        /* keep the original error */
      }
      return missing ? fail("NotFound", `no such file: ${path}`) : failure;
    };

    const preview = (port: number): Preview => ({
      auth: {
        headers: { Authorization: `Bearer ${apiKey()}` },
        type: "header",
      },
      port,
      url: client(ctx).proxyUrl(id, port, "/"),
    });

    const handle: DriverHandle<IsorunRaw> = {
      async deleteSnapshot(ref, c) {
        await client(c).deleteSnapshot(ref);
      },
      async destroy(c) {
        try {
          await client(c).destroyRun(id);
        } catch (error) {
          if (!isStatus(error, 404, 410)) {
            throw error;
          }
        }
      },
      async download(path, c) {
        try {
          const res = await client(c).downloadFile(id, path);
          return res.body ?? new Response(new Uint8Array()).body!;
        } catch (error) {
          throw await missingOr(path, error, c);
        }
      },
      exec(cmd, o, c): DriverExec {
        const queue = new AsyncQueue<OutputEvent>();
        const abort = new AbortController();
        let killed = false;
        for (const s of [o.signal, c.signal]) {
          if (s?.aborted) {
            abort.abort(s.reason);
          }
          s?.addEventListener("abort", () => abort.abort(s.reason), {
            once: true,
          });
        }
        void (async () => {
          try {
            if (o.user) {
              throw fail(
                "Validation",
                "Isorun runs commands as the image's user; it has no per-command user"
              );
            }
            const sec = seconds(o.timeoutMs ?? execTimeoutMs);
            const started = Date.now();
            const r = await client(c).exec(id, command(cmd), sec, abort.signal);
            if (typeof r.exit_code !== "number") {
              throw new SandboxError(
                "Provider",
                "isorun exec answered without an exit_code",
                { provider: P }
              );
            }
            // Isorun doesn't document what a command past its `timeout`
            // answers; a non-zero exit at the deadline is that timeout.
            if (
              o.timeoutMs !== undefined &&
              r.exit_code !== 0 &&
              Date.now() - started >= sec * 1000
            ) {
              throw new SandboxError(
                "Timeout",
                `command ran past its timeoutMs (${o.timeoutMs} ms)`,
                { provider: P, timedOut: true }
              );
            }
            if (r.stdout) {
              queue.push({ data: r.stdout, type: "stdout" });
            }
            if (r.stderr) {
              queue.push({ data: r.stderr, type: "stderr" });
            }
            queue.push({ exitCode: r.exit_code, type: "exit" });
            queue.close();
          } catch (error) {
            queue.fail(
              killed
                ? new SandboxError(
                    "Provider",
                    "kill() dropped the exec request; Isorun has no call to signal a running command, so it may run on in the sandbox until its timeout",
                    {
                      aborted: true,
                      cause: error,
                      provider: P,
                      retryable: false,
                    }
                  )
                : wrap(error)
            );
          }
        })();
        return {
          async kill() {
            killed = true;
            abort.abort();
          },
          pid: Promise.resolve(""),
          [Symbol.asyncIterator]: () => queue.iterator(),
        };
      },
      exposePort(port, eo) {
        if (eo.private === false) {
          throw fail(
            "Validation",
            "Isorun has no public port URLs: every proxy URL needs your API key"
          );
        }
        return preview(port);
      },
      async fork(count, c) {
        const children = await client(c).fork(id, count);
        if (children.length !== count) {
          await Promise.allSettled(
            children.map((ch) => client(c).destroyRun(ch.id))
          );
          throw new SandboxError(
            "Provider",
            `fork of ${id}: asked for ${count}, Isorun started ${children.length}`,
            { provider: P }
          );
        }
        return children.map((ch) => makeHandle(ch, envState, c));
      },
      async getInfo(c) {
        const r = await client(c).getRun(id);
        raw.run = { ...raw.run, ...r };
        return toInfo({ ...r, id: r.id ?? id });
      },
      id,
      async listSnapshots(c) {
        const all = await client(c).listSnapshots();
        return all
          .filter((s) => s.run_id === undefined || s.run_id === id)
          .map((s) => snapshotRef(s, s.id));
      },
      async pause(c) {
        await client(c).hibernate(id);
      },
      async proxyFetch(port, path, init, c) {
        const headers = new Headers(init?.headers);
        for (const [k, v] of Object.entries(client(c).authHeaders)) {
          headers.set(k, v);
        }
        // Never let fetch follow a redirect: the server in the sandbox controls
        // the response, and a same-origin 307 to another /v1/runs route would
        // be replayed with the account key (and the method and body). The 3xx
        // goes back to the caller unfollowed.
        return (opts.fetch ?? c.fetch)(client(c).proxyUrl(id, port, path), {
          ...init,
          headers,
          redirect: "manual",
        });
      },
      raw,
      async readFile(path, c) {
        try {
          const res = await client(c).downloadFile(id, path);
          return new Uint8Array(await res.arrayBuffer());
        } catch (error) {
          throw await missingOr(path, error, c);
        }
      },
      async resume(c) {
        await client(c).resume(id);
      },
      async setTimeout(ttlMs, c) {
        await client(c).setTimeout(id, seconds(ttlMs));
      },
      async snapshot(_o, c): Promise<SnapshotRef> {
        const s = await client(c).snapshot(id);
        return snapshotRef(s, s.snapshot_id);
      },
      async upload(path, data, c) {
        await client(c).uploadFile(id, path, await toBytes(data));
      },
      async writeFile(path, data, c) {
        await client(c).uploadFile(id, path, data);
      },
    };
    return handle;
  };

  // ---- provider ------------------------------------------------------------

  const provider: SandboxProvider<IsorunCaps, IsorunRaw> = {
    capabilities: ISORUN_CAPS,
    async connect(id, ctx) {
      return makeHandle(await client(ctx).getRun(id), "unknown", ctx);
    },
    async create(spec, ctx) {
      const env = checkSpec(spec, keyRegion());
      const api = client(ctx);
      let run: IsorunRun;
      let envState: EnvState;
      if (spec.fromSnapshot) {
        if (opts.credentials && Object.keys(opts.credentials).length > 0) {
          throw fail(
            "Validation",
            "Isorun's restore takes no credentials; they come from the snapshot's sandbox"
          );
        }
        run = await api.restore(spec.fromSnapshot);
        envState = "unknown";
      } else {
        run = await api.createRun(
          createBody(spec, { credentials: opts.credentials, image })
        );
        envState = "none";
      }
      try {
        if (spec.fromSnapshot && spec.lifecycle?.idleTimeoutMs !== undefined) {
          await api.setTimeout(run.id, seconds(spec.lifecycle.idleTimeoutMs));
        }
        if (Object.keys(env).length > 0) {
          await writeEnv(ctx, run.id, env);
          envState = "file";
        }
      } catch (error) {
        await api.destroyRun(run.id).catch(() => {
          /* best effort */
        });
        throw error;
      }
      return makeHandle(run, envState, ctx);
    },
    flags: ISORUN_FLAGS,
    async *list(filter: ListFilter | undefined, ctx) {
      if (filter?.metadata && Object.keys(filter.metadata).length > 0) {
        throw new NotSupportedError(
          P,
          "list({ metadata }): Isorun sandboxes have no labels"
        );
      }
      const limit = filter?.limit;
      if (limit !== undefined && limit <= 0) {
        return;
      }
      let n = 0;
      for (const run of await client(ctx).listRuns()) {
        const info = toInfo(run);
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
    mapError: mapIsorunError,
    name: P,
    async verify(ctx) {
      await client(ctx).listRuns();
      return undefined;
    },
  };

  return provider;
});

/** Isorun sandboxes (`sbox-sdk/isorun`). */
export const isorun = factory;
