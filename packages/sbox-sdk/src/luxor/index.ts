/** Luxor Agent Cloud microVMs. Requires @luxorai/sandbox 1.7 and Node 22+. */
import { createHash } from "node:crypto";

import type {
  ClientOptions,
  CreateOptions,
  FileInfo as LuxorFileInfo,
  LuxorSandbox,
  ProcessRunHandle,
  Session,
  SessionState,
  Snapshot,
  Template,
  Volume,
} from "@luxorai/sandbox";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  envValue,
  NotSupportedError,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverProcess,
  EgressPolicy,
  ExecOptions,
  FileBody,
  FileInfo,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  ResourceSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
  TemplateRef,
  VolumeInfo,
} from "../adapter/index.js";

export interface LuxorOptions extends ClientOptions {
  /** Default Luxor registry image ID/ref. Not an arbitrary Docker Hub image. */
  image?: string;
  /** Explicit workspace scope for service credentials. */
  workspaceId?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
}
export const LUXOR_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "unsupported",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "native",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "native",
  pause: "native",
  privatePreview: "unsupported",
  proxiedFetch: "unsupported",
  pty: "unsupported",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "unsupported",
  streaming: "native",
  templateBuild: "native",
  volumes: "native",
} as const satisfies CapabilityMap;
export type LuxorCaps = typeof LUXOR_CAPS;
export type LuxorRaw = Session;
type Mod = typeof import("@luxorai/sandbox");
let mod: Promise<Mod> | undefined;
const load = (): Promise<Mod> => (mod ??= import("@luxorai/sandbox"));
const PROVIDER = "luxor";
const DAY = 86_400_000;
const MiB = 1024 ** 2;
const validation = (message: string) =>
  new SandboxError("Validation", message, { provider: PROVIDER });
const unsupported = (feature: string) =>
  new NotSupportedError(PROVIDER, feature);

/** SDK named errors and underlying ConnectRPC/HTTP errors, without loading the SDK. */
export function mapLuxorError(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) return err;
  if (!(err instanceof Error)) return undefined;
  const status =
    "status" in err && typeof err.status === "number"
      ? err.status
      : "statusCode" in err && typeof err.statusCode === "number"
        ? err.statusCode
        : undefined;
  const code = "code" in err ? err.code : undefined;
  const opts = { cause: err, provider: PROVIDER, status };
  if (
    status === 401 ||
    status === 403 ||
    code === 16 ||
    code === 7 ||
    /^(MissingAuthToken|InvalidAuthToken|Unauthorized|PermissionDenied)Error$/.test(
      err.name
    )
  )
    return new SandboxError("Unauthorized", err.message, {
      ...opts,
      retryable: false,
    });
  if (status === 404 || code === 5 || err.name.endsWith("NotFoundError"))
    return new SandboxError("NotFound", err.message, opts);
  if (
    status === 409 ||
    code === 6 ||
    code === 9 ||
    code === 10 ||
    /^(InvalidState|TemplateExists|VolumeInUse|VolumeSyncPending|TemplateBuildInProgress)Error$/.test(
      err.name
    )
  )
    return new SandboxError("Conflict", err.message, opts);
  if (
    status === 429 ||
    code === 8 ||
    /^(QuotaExceeded|RateLimited|CapacityUnavailable|PortLimitExceeded|VolumeLimitExceeded)Error$/.test(
      err.name
    )
  )
    return new SandboxError("QuotaExceeded", err.message, {
      ...opts,
      retryable: true,
    });
  if (
    status === 408 ||
    status === 504 ||
    code === 4 ||
    /Timeout|AbortError/.test(err.name)
  )
    return new SandboxError("Timeout", err.message, opts);
  if (
    status === 400 ||
    status === 422 ||
    code === 3 ||
    /^Invalid.*Error$/.test(err.name)
  )
    return new SandboxError("Validation", err.message, opts);
  if (err.cause instanceof Error) {
    const nested = mapLuxorError(err.cause);
    if (nested && nested.code !== "Provider")
      return new SandboxError(nested.code, err.message, {
        ...opts,
        retryable: nested.retryable,
      });
  }
  return new SandboxError("Provider", err.message, {
    ...opts,
    retryable: code === 14 || (status !== undefined && status >= 500),
  });
}

export function mapLuxorState(state: SessionState): SandboxState {
  switch (state) {
    case "CREATING":
    case "RESUMING":
      return "creating";
    case "RUNNING":
      return "running";
    case "PAUSING":
      return "suspending";
    case "PAUSED":
      return "paused";
    case "USER_SHUTDOWN":
      return "stopped";
    case "TERMINATING":
    case "TERMINATED":
      return "destroyed";
    case "UNSPECIFIED":
      return "unknown";
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

// Hex survives Luxor's lowercasing/trim of tags and preserves metadata case exactly.
export function metadataTags(metadata: Record<string, string>): string[] {
  return Object.entries(metadata).map(
    ([k, v]) =>
      `sbox-meta-${Buffer.from(JSON.stringify([k, v])).toString("hex")}`
  );
}
function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function duration(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value > DAY)
    throw validation(
      "Luxor lifetime must be greater than 0 and at most 24 hours"
    );
  return value;
}
function resources(
  r: ResourceSpec = {}
): Pick<CreateOptions, "cpuCores" | "memoryMb" | "diskSizeGb"> {
  if (r.gpu !== undefined || r.gpuCount !== undefined)
    throw unsupported("GPU resources");
  if (r.shmMB !== undefined) throw unsupported("resources.shmMB");
  if (
    r.vcpus !== undefined &&
    (!Number.isInteger(r.vcpus) || r.vcpus < 1 || r.vcpus > 128)
  )
    throw validation(
      "Luxor vcpus must be an integer in 1..128; workspace limits may be lower"
    );
  if (
    r.memoryMB !== undefined &&
    (!Number.isInteger(r.memoryMB) ||
      r.memoryMB < 128 ||
      r.memoryMB > 524_288 ||
      r.memoryMB % 2 !== 0)
  )
    throw validation(
      "Luxor memoryMB must be even and in 128..524288; workspace limits may be lower"
    );
  const diskSizeGb =
    r.diskMB === undefined ? undefined : Math.ceil(r.diskMB / 1024);
  if (
    diskSizeGb !== undefined &&
    (!Number.isFinite(diskSizeGb) || diskSizeGb < 5 || diskSizeGb > 100)
  )
    throw validation("Luxor diskMB must request 5..100 GiB");
  return { cpuCores: r.vcpus, diskSizeGb, memoryMb: r.memoryMB };
}
export function luxorNetwork(
  policy?: EgressPolicy
): Pick<CreateOptions, "allowOutbound" | "allowDomains" | "allowCidrs"> {
  if (!policy) return {};
  if (
    policy.deny &&
    ((policy.deny.domains?.length ?? 0) || (policy.deny.cidrs?.length ?? 0))
  )
    throw unsupported("network.deny");
  if (policy.inject?.length)
    throw unsupported(
      "network.inject (Luxor requires guest secrets:// placeholders instead of automatic header injection)"
    );
  if (policy.mode === "allow-all") {
    if (policy.domains?.length || policy.cidrs?.length)
      throw validation("allow-all cannot carry allowlists");
    return { allowOutbound: true };
  }
  if (policy.mode === "block-all") return { allowOutbound: false };
  if (!policy.domains?.length && !policy.cidrs?.length)
    return { allowOutbound: false };
  if (
    policy.domains?.some((d) => !d.trim()) ||
    policy.cidrs?.some((c) => !c.trim())
  )
    throw validation("Luxor allowlists cannot contain empty destinations");
  return {
    allowCidrs: policy.cidrs,
    allowDomains: policy.domains,
    allowOutbound: true,
  };
}
export function luxorCreateOptions(
  spec: ResolvedSandboxSpec,
  ctx: CallContext,
  defaults: LuxorOptions = {}
): CreateOptions {
  if (spec.region !== undefined) throw unsupported("region");
  if (spec.previewVisibility === "private")
    throw unsupported("private preview");
  if (spec.templateRef && spec.templateRef.provider !== PROVIDER)
    throw validation("templateRef belongs to another provider");
  const template = spec.template ?? spec.templateRef?.id;
  if (spec.fromSnapshot && template)
    throw validation("Choose template or fromSnapshot");
  const lifecycle = spec.lifecycle;
  if (lifecycle?.idleTimeoutMs !== undefined)
    throw unsupported(
      "lifecycle.idleTimeoutMs (Luxor does not auto-pause on idle)"
    );
  if (lifecycle?.autoResume) throw unsupported("lifecycle.autoResume");
  if (lifecycle?.onIdle && lifecycle.onIdle !== "pause")
    throw unsupported(`lifecycle.onIdle=${lifecycle.onIdle}`);
  const env = { ...spec.env };
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress") throw unsupported("egress secrets");
    if (secret.value === undefined)
      throw unsupported(
        "named secret references; pass an inline env secret value"
      );
    env[secret.envVar ?? secret.name] = secret.value;
  }
  const key = ctx.idempotencyKey ?? spec.idempotencyKey;
  return {
    ...resources(spec.resources),
    ...luxorNetwork(spec.network),
    allowInbound: true,
    env,
    image: spec.fromSnapshot ? undefined : (template ?? defaults.image),
    maxDurationMs:
      lifecycle?.maxAgeMs === undefined
        ? undefined
        : duration(lifecycle.maxAgeMs),
    metadata: { ...spec.metadata },
    name: spec.name ?? (key ? `sbox-${hash(key).slice(0, 32)}` : undefined),
    snapshotId: spec.fromSnapshot,
    tags: [
      ...metadataTags(spec.metadata ?? {}),
      ...(key ? [`sbox-idem-${hash(key)}`] : []),
    ],
    volumes: spec.volumes?.map(({ id, ...mount }) => ({
      ...mount,
      volumeId: id,
    })),
    workspaceId: defaults.workspaceId,
    waitReady: true,
  };
}
function info(s: Session): SandboxInfo {
  return {
    id: s.id,
    metadata: s.metadata,
    name: s.name || undefined,
    provider: PROVIDER,
    raw: s,
    state:
      s.runtimeState === "FAILED" && s.state === "RUNNING"
        ? "error"
        : mapLuxorState(s.state),
  };
}
function snapshotRef(s: Snapshot): SnapshotRef {
  return {
    createdAt: s.createdAt,
    id: s.id,
    includesMemory: s.memoryBytes > 0,
    name: s.name,
    provider: PROVIDER,
    raw: s,
  };
}
function volumeInfo(v: Volume): VolumeInfo {
  return {
    createdAt: v.createdAt,
    id: v.id,
    name: v.name,
    raw: v,
    sizeMB: v.sizeBytes / MiB,
  };
}
function fileInfo(f: LuxorFileInfo): FileInfo {
  return {
    path: f.path,
    size: Number(f.size),
    type: f.isSymlink ? "symlink" : f.isDir ? "dir" : "file",
    mtime: new Date(Number(f.modifiedUnixNs / 1_000_000n)),
  };
}
function bodyStream(body: FileBody): ReadableStream<Uint8Array> {
  if (body instanceof ReadableStream) return body;
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });
}
function preview(p: Awaited<ReturnType<Session["exposePort"]>>): Preview {
  return {
    auth: { type: "public" },
    expiresAt: p.expiresAt,
    port: p.port,
    url: p.previewUrl,
  };
}

function execute(
  session: Session,
  cmd: string,
  opts: ExecOptions,
  ctx: CallContext,
  keepStdin: boolean
): DriverExec & { native: ProcessRunHandle } {
  if (opts.user !== undefined) throw unsupported("exec.user");
  const signal =
    opts.signal && ctx.signal
      ? AbortSignal.any([opts.signal, ctx.signal])
      : (opts.signal ?? ctx.signal);
  const native = session.run(["sh", "-c", cmd], {
    cwd: opts.cwd,
    env: opts.env,
    signal,
    streamOnly: true,
    timeoutMs: opts.timeoutMs,
  });
  const queue = new AsyncQueue<OutputEvent>();
  const stdin = native.stdin.getWriter();
  let wroteStdin = false;
  // The guest waits for EOF on an open stdin, so a run() of `cat` or `read`
  // would hang. Like the SDK's own exec(), close it unless the caller writes
  // in the same tick; spawn() keeps it open for interactive use.
  if (!keepStdin)
    setTimeout(() => {
      if (!wroteStdin) void stdin.close().catch(() => {});
    }, 0);
  async function pump(
    stream: ReadableStream<Uint8Array>,
    type: "stdout" | "stderr"
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const data = decoder.decode(chunk.value, { stream: true });
        if (data) queue.push({ data, type });
      }
      const tail = decoder.decode();
      if (tail) queue.push({ data: tail, type });
    } finally {
      reader.releaseLock();
    }
  }
  void Promise.all([
    Promise.resolve(native),
    pump(native.stdout, "stdout"),
    pump(native.stderr, "stderr"),
  ])
    .then(([result]) => {
      if (
        result.timedOut ||
        result.reason === "timeout" ||
        result.reason === "grace_timeout"
      )
        throw new SandboxError(
          "Timeout",
          "Luxor command exceeded its execution budget",
          { provider: PROVIDER }
        );
      queue.push({
        exitCode: result.exitCode,
        signal: result.signal,
        type: "exit",
      });
      queue.close();
    })
    .catch((err: unknown) =>
      queue.fail(mapLuxorError(err) ?? SandboxError.wrap(err, PROVIDER))
    );
  const pid = native.pid.then(String);
  // An exec can fail before the caller reads pid.
  void pid.catch(() => {});
  return {
    native,
    pid,
    [Symbol.asyncIterator]: () => queue.iterator(),
    kill: (sig) => (sig ? native.signal(sig) : native.kill()),
    writeStdin: (data) => {
      wroteStdin = true;
      return stdin.write(data);
    },
    closeStdin: () => stdin.close(),
  };
}
function handle(session: Session, client: LuxorSandbox): DriverHandle<Session> {
  const processes = new Map<string, DriverProcess>();
  return {
    id: session.id,
    name: session.name,
    raw: session,
    getInfo: async () => {
      await session.refresh();
      return info(session);
    },
    destroy: () => session.close(),
    exec: (cmd, opts, ctx) => execute(session, cmd, opts, ctx, false),
    spawn: async (cmd, opts, ctx) => {
      const exec = execute(session, cmd, opts, ctx, true);
      const id = await exec.pid;
      const process = { ...exec, id };
      processes.set(id, process);
      return process;
    },
    connectProcess: (id) => {
      const process = processes.get(id);
      if (!process)
        throw unsupported("reattaching a process from a different handle");
      return process;
    },
    killProcess: async (id, signal) => {
      const process = processes.get(id);
      if (process) {
        await process.kill(signal);
        return;
      }
      if (
        !/^\d+$/.test(id) ||
        (signal !== undefined && !/^(SIG)?[A-Z0-9]+$/.test(signal))
      )
        throw validation("Invalid process ID or signal");
      const result = await session.run([
        "kill",
        `-${(signal ?? "KILL").replace(/^SIG/, "")}`,
        id,
      ]);
      if (result.exitCode !== 0)
        throw new SandboxError("NotFound", `Cannot signal process ${id}`, {
          provider: PROVIDER,
        });
    },
    readFile: async (path) =>
      new Uint8Array(
        await new Response(await session.readFileStream(path)).arrayBuffer()
      ),
    writeFile: (path, data) => session.writeFileStream(path, bodyStream(data)),
    upload: (path, data) => session.writeFileStream(path, bodyStream(data)),
    download: (path) => session.readFileStream(path),
    listDir: async (path) =>
      (await session.list(path, { includeHidden: true })).map((f) => ({
        ...fileInfo(f),
        name: f.path.split("/").pop() ?? f.path,
      })),
    stat: async (path) => fileInfo(await session.stat(path)),
    mkdir: async (path, recursive) => {
      if (!recursive) {
        const parent = path.replace(/\/+$/, "").replace(/\/[^/]+$/, "") || ".";
        const stat = await session.stat(parent);
        if (!stat.isDir) throw validation("Parent path is not a directory");
      }
      await session.mkdir(path);
    },
    remove: async (path, recursive) => {
      if (
        !recursive &&
        (await session.stat(path)).isDir &&
        (await session.list(path, { includeHidden: true })).length > 0
      )
        throw validation("Directory is not empty; use recursive removal");
      await session.remove(path);
    },
    exposePort: async (port, opts) => {
      if (opts.private)
        throw unsupported(
          "private preview (dial is a raw transport, not browser auth)"
        );
      return preview(await session.exposePort(port));
    },
    unexposePort: (port) => session.unexposePort(port),
    listPorts: async () => (await session.listExposedPorts()).map(preview),
    pause: () => session.pause(),
    resume: () => session.resume(),
    setTimeout: (ttlMs) =>
      session.update({ maxDurationMs: duration(ttlMs), sticky: false }),
    getMetrics: async () => {
      const m = await session.metrics();
      return {
        cpuPercent: m.cpu.averagePercent,
        memoryTotalMB: m.memory.limitBytes / MiB,
        memoryUsedMB:
          m.memory.averageBytes === undefined
            ? undefined
            : m.memory.averageBytes / MiB,
        raw: m,
        timestamp: m.windowEnd ?? new Date(),
      };
    },
    snapshot: async (opts) => {
      if (opts.mode === "filesystem")
        throw unsupported(
          "filesystem-only snapshots; Luxor captures disk and memory"
        );
      return snapshotRef(
        await client.createSnapshotAndWait(session.id, { name: opts.name })
      );
    },
    listSnapshots: async () =>
      (await client.listSessionSnapshots(session.id)).map(snapshotRef),
    deleteSnapshot: async (id) => {
      await client.deleteSnapshot(id);
    },
    fork: async (count) => {
      if (!Number.isInteger(count) || count < 1 || count > 10)
        throw validation("Luxor forks require count in 1..10");
      await session.refresh();
      if (session.volumeMounts.length)
        throw unsupported("fork with attached volumes");
      try {
        return (await session.fork({ count, wait: true })).map((s) =>
          handle(s, client)
        );
      } catch (err) {
        const sdk = await load();
        if (err instanceof sdk.ForkFailedError)
          await Promise.allSettled(err.sessions.map((child) => child.close()));
        throw err;
      }
    },
  };
}

function templateRef(t: Template): TemplateRef | undefined {
  const build = t.latestBuild;
  const id = build?.image?.digestRef || build?.imageDigestRef;
  if (build?.state !== "READY" || !id) return undefined;
  return {
    cacheKey: t.tags.find((tag) => tag.startsWith("sbox-cache-"))?.slice(11),
    createdAt: t.createdAt,
    id,
    name: t.name,
    provider: PROVIDER,
    raw: t,
  };
}

// `@luxorai/sandbox` resolves three credential-bearing URLs: each family is
// option-first, then a LUXOR_* env var before its TENKI_* alias, then a
// default (client.js:53,56; workspace.js:18; constants.js:19-21). A whitespace
// option counts as unset for the client, so mirror the SDK's `trim()` check.
const LUXOR_BASE_URL_ENVS = [
  "LUXOR_API_ENDPOINT",
  "LUXOR_API_URL",
  "TENKI_API_ENDPOINT",
  "TENKI_API_URL",
] as const;
const LUXOR_GATEWAY_URL_ENVS = [
  "LUXOR_SANDBOX_GATEWAY_URL",
  "TENKI_SANDBOX_GATEWAY_URL",
] as const;
const LUXOR_CLOUD_API_URL_ENVS = [
  "LUXOR_CLOUD_API_URL",
  "TENKI_CLOUD_API_URL",
] as const;

/** First set env var in the SDK's precedence order, or undefined. */
function luxorEnvWinner(
  names: readonly string[]
): { name: string; value: string } | undefined {
  for (const name of names) {
    const value = envValue(name)?.trim();
    if (value) {
      return { name, value };
    }
  }
  return undefined;
}

export function luxor(
  options: LuxorOptions = {}
): SandboxProvider<LuxorCaps, LuxorRaw> {
  assertSecureBaseUrl(options.baseUrl, {
    allow: options.allowInsecureBaseUrl,
    option: "baseUrl",
    provider: PROVIDER,
  });
  assertSecureBaseUrl(options.gatewayAddress, {
    allow: options.allowInsecureBaseUrl,
    option: "gatewayAddress",
    provider: PROVIDER,
  });
  // Each env family is only read when its option is unset; validate the value
  // that would actually win so an env-injected http:// URL cannot carry the
  // auth token (or pin the SSH gateway / cloud API to cleartext).
  const optionSet = (value: string | undefined) =>
    value !== undefined && value.trim() !== "";
  for (const [covered, envs] of [
    [optionSet(options.baseUrl), LUXOR_BASE_URL_ENVS],
    [optionSet(options.gatewayAddress), LUXOR_GATEWAY_URL_ENVS],
    [optionSet(options.baseUrl), LUXOR_CLOUD_API_URL_ENVS],
  ] as const) {
    if (covered) {
      continue;
    }
    const winner = luxorEnvWinner(envs);
    if (winner) {
      assertSecureBaseUrl(winner.value, {
        allow: options.allowInsecureBaseUrl,
        option: winner.name,
        provider: PROVIDER,
      });
    }
  }
  let clientPromise: Promise<LuxorSandbox> | undefined;
  const client = () =>
    (clientPromise ??= load().then(
      ({ LuxorSandbox }) => new LuxorSandbox(options)
    ));
  const pendingCreates = new Map<string, Promise<DriverHandle<Session>>>();
  return {
    name: PROVIDER,
    capabilities: LUXOR_CAPS,
    flags: {
      exitCodeNative: true,
      // Luxor has no server-side idempotency token or unique-name guarantee.
      // A retry lists sessions by the key's `sbox-idem-` tag before creating
      // (and one provider instance shares an in-flight create), so a retry
      // racing the first attempt from another process can still make a twin.
      idempotency: "best-effort",
      // No fixed size tiers (vcpus and memory are free-form), so `sizes` keeps
      // the default ladder. The server caps on tags and exposed ports are not
      // published in the SDK, so no `limits` are declared.
      specSupport: {
        diskMB: "approximate", // rounded up to a whole GiB
        gpu: "rejected",
        idleTimeoutMs: "rejected", // sessions never auto-pause on idle
        shmMB: "rejected",
      },
      perCommandEnvCwd: true,
      preservesDiskOnStop: true,
      preservesMemoryOnPause: true,
      previewBrowserAuth: false,
      previewModel: "subdomain",
      resumeChangesId: false,
      templateSources: ["image", "snapshot"],
    },
    mapError: mapLuxorError,
    async create(spec, ctx) {
      ctx.signal?.throwIfAborted();
      const config = luxorCreateOptions(spec, ctx, options);
      const key = ctx.idempotencyKey ?? spec.idempotencyKey;
      const create = async () => {
        const c = await client();
        if (key) {
          const existing = (
            await c.list({
              tags: [`sbox-idem-${hash(key)}`],
              workspaceId: options.workspaceId,
            })
          ).find((s) => s.state !== "TERMINATED" && s.state !== "TERMINATING");
          if (existing) {
            if (existing.state === "CREATING" || existing.state === "RESUMING")
              await existing.waitReady(undefined, ctx.signal);
            // The first attempt may have died before exposing its ports.
            if (spec.ports?.length) {
              const open = new Set(
                (await existing.listExposedPorts()).map((p) => p.port)
              );
              for (const port of spec.ports)
                if (!open.has(port)) await existing.exposePort(port);
            }
            return handle(existing, c);
          }
        }
        let session: Session;
        try {
          session = await c.create(config);
        } catch (err) {
          const sdk = await load();
          if (
            err instanceof sdk.WaitReadyFailedError ||
            err instanceof sdk.TemplateRuntimeFailedError
          )
            await err.session.close().catch(() => {});
          throw err;
        }
        try {
          ctx.signal?.throwIfAborted();
          for (const port of spec.ports ?? []) await session.exposePort(port);
        } catch (err) {
          await session.close().catch(() => {});
          throw err;
        }
        return handle(session, c);
      };
      if (!key) return create();
      const pending = pendingCreates.get(key);
      if (pending) return pending;
      const promise = create();
      pendingCreates.set(key, promise);
      try {
        return await promise;
      } finally {
        pendingCreates.delete(key);
      }
    },
    async connect(id, ctx) {
      ctx.signal?.throwIfAborted();
      const c = await client();
      return handle(await c.get(id), c);
    },
    async *list(filter, ctx) {
      ctx.signal?.throwIfAborted();
      if (
        filter?.limit !== undefined &&
        (!Number.isInteger(filter.limit) || filter.limit < 0)
      )
        throw validation("list.limit must be a nonnegative integer");
      if (filter?.limit === 0) return;
      const sessions = await (
        await client()
      ).list({
        includeTerminated: filter?.state === "destroyed",
        tags: metadataTags(filter?.metadata ?? {}),
        workspaceId: options.workspaceId,
      });
      let count = 0;
      for (const session of sessions) {
        ctx.signal?.throwIfAborted();
        const value = info(session);
        if (filter?.state && value.state !== filter.state) continue;
        if (
          filter?.metadata &&
          !Object.entries(filter.metadata).every(
            ([k, v]) => value.metadata[k] === v
          )
        )
          continue;
        yield value;
        if (++count >= (filter?.limit ?? Infinity)) return;
      }
    },
    async verify(ctx) {
      ctx.signal?.throwIfAborted();
      await (await client()).whoAmI();
      return {};
    },
    volumes: {
      async create(spec, ctx) {
        ctx.signal?.throwIfAborted();
        if (spec.region !== undefined) throw unsupported("volume.region");
        const sizeBytes = (spec.sizeMB ?? 1024) * MiB;
        if (
          !Number.isSafeInteger(sizeBytes) ||
          sizeBytes < MiB ||
          sizeBytes > 50 * 1024 * MiB
        )
          throw validation("Luxor volumes must be 1 MiB..50 GiB");
        const c = await client();
        const v = await c.createVolume({
          name: spec.name,
          sizeBytes,
          workspaceId: options.workspaceId,
        });
        try {
          return volumeInfo(
            await c.waitVolumeReady(v.id, undefined, ctx.signal)
          );
        } catch (err) {
          // The caller never sees the id, so a volume that did not become
          // ready would otherwise be orphaned.
          await c.deleteVolume(v.id).catch(() => {});
          throw err;
        }
      },
      async get(idOrName) {
        const c = await client();
        // List handles both IDs and names without treating an authorization failure as absence.
        const v = (
          await c.listVolumes({ workspaceId: options.workspaceId })
        ).find((v) => v.id === idOrName || v.name === idOrName);
        return v ? volumeInfo(v) : undefined;
      },
      async *list() {
        for (const v of await (
          await client()
        ).listVolumes({ workspaceId: options.workspaceId }))
          yield volumeInfo(v);
      },
      async delete(id, ctx) {
        await (await client()).deleteVolume(id, ctx.signal);
      },
    },
    templates: {
      async build(spec, opts, ctx) {
        ctx.signal?.throwIfAborted();
        opts.signal?.throwIfAborted();
        if (spec.source.dockerfile !== undefined)
          throw unsupported(
            "Dockerfile templates; use a Luxor registry image or snapshot"
          );
        if (spec.source.image !== undefined && spec.source.registryAuth)
          throw unsupported("template registryAuth");
        if (spec.user !== undefined) throw unsupported("template.user");
        const { TemplateSpec } = await load();
        let recipe = new TemplateSpec();
        recipe =
          spec.source.image === undefined
            ? recipe.fromSnapshot(spec.source.snapshot)
            : recipe.fromImage(spec.source.image);
        if (spec.workdir) recipe = recipe.workdir(spec.workdir);
        if (spec.env) recipe = recipe.buildEnv(spec.env).runtimeEnv(spec.env);
        if (spec.resources) {
          if (
            spec.resources.memoryMB !== undefined &&
            spec.resources.memoryMB < 512
          )
            throw validation(
              "Luxor template memoryMB must be at least 512 MiB"
            );
          recipe = recipe.resources(resources(spec.resources));
        }
        if (spec.startCmd) recipe = recipe.start(spec.startCmd);
        if (spec.readyCmd) recipe = recipe.readyWhen([{ exec: spec.readyCmd }]);
        const violations = recipe.validate();
        if (violations.length)
          throw validation(
            violations.map((v) => `${v.field}: ${v.message}`).join("; ")
          );
        const c = await client();
        opts.onEvent({ status: "queued", type: "status" });
        const t = await c.createTemplate({
          name: spec.name,
          spec: recipe,
          tags: [`sbox-cache-${spec.cacheKey}`],
          workspaceId: options.workspaceId,
        });
        let ref: TemplateRef;
        try {
          const build = await c.buildTemplate(t.id, {
            onEvent: (e) => {
              if (e.type === "log")
                opts.onEvent({
                  line: e.data,
                  stream: e.stream === "system" ? undefined : e.stream,
                  type: "log",
                });
              else
                opts.onEvent({
                  message: e.message,
                  status: e.state === "failed" ? "failed" : "building",
                  type: "status",
                });
            },
            signal: opts.signal ?? ctx.signal,
            waitForCompletion: true,
          });
          const built = templateRef({ ...t, latestBuild: build });
          if (!built)
            throw new SandboxError(
              "Provider",
              build.error ||
                "Luxor template build did not produce a ready image",
              { provider: PROVIDER }
            );
          ref = built;
        } catch (err) {
          // Template names are unique, so a record left behind by a failed or
          // aborted build would make every rebuild of the same spec conflict.
          await c.deleteTemplate(t.id).catch(() => {});
          throw err;
        }
        opts.onEvent({ status: "ready", type: "status" });
        return ref;
      },
      async lookup(idOrKey) {
        const all = await (
          await client()
        ).listTemplates({ workspaceId: options.workspaceId });
        for (const t of all) {
          const ref = templateRef(t);
          if (
            ref &&
            (ref.id === idOrKey ||
              ref.name === idOrKey ||
              ref.cacheKey === idOrKey ||
              t.id === idOrKey)
          )
            return ref;
        }
        return undefined;
      },
      async *list() {
        for (const t of await (
          await client()
        ).listTemplates({ workspaceId: options.workspaceId })) {
          const ref = templateRef(t);
          if (ref) yield ref;
        }
      },
    },
    async dispose() {
      if (clientPromise) (await clientPromise).close();
    },
  };
}
