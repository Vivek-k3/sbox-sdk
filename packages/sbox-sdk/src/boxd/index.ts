/** Node-only boxd adapter. The gRPC SDK loads on first use, never on import. */
import type {
  Boxd,
  Machine,
  MachineConfig,
  MachineCreateParams,
  MachineSpec,
  ExecStream,
  FsEntry,
  Snapshot,
  Disk,
} from "@boxd-sh/sdk";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  envValue,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverPty,
  EgressPolicy,
  ExecOptions,
  FileBody,
  FileInfo,
  OutputEvent,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
  TemplateRef,
  TemplateSpec,
  VolumeInfo,
} from "../adapter/index.js";

type Mod = typeof import("@boxd-sh/sdk");
export interface BoxdOptions {
  apiKey?: string;
  token?: string;
  /** Self-hosted cluster; SDK fallback: BOXD_BASE_URL. */
  baseUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  region?: string;
  org?: string;
  image?: string;
  timeoutMs?: number;
}
export interface BoxdRaw {
  client: Boxd;
  machine: Machine;
}
export const BOXD_CAPS = {
  background: "unsupported",
  codeInterpreter: "unsupported",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "native",
  gpu: "unsupported",
  killProcess: "unsupported",
  list: "native",
  metrics: "unsupported",
  pause: "native",
  privatePreview: "unsupported",
  proxiedFetch: "unsupported",
  pty: "native",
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
export type BoxdCaps = typeof BOXD_CAPS;
const validation = (message: string) =>
  new SandboxError("Validation", message, { provider: "boxd" });
const timeout = (message = "boxd operation cancelled") =>
  new SandboxError("Timeout", message, { provider: "boxd" });
function check(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw timeout();
  }
}
export function mapBoxdError(err: unknown): SandboxError | undefined {
  if (err instanceof SandboxError) {
    return err;
  }
  if (!(err instanceof Error)) {
    return undefined;
  }
  const grpc =
    "grpcCode" in err && typeof err.grpcCode === "number"
      ? err.grpcCode
      : undefined;
  const status =
    "httpStatus" in err && typeof err.httpStatus === "number"
      ? err.httpStatus
      : "status" in err && typeof err.status === "number"
        ? err.status
        : undefined;
  const code = "code" in err ? err.code : undefined;
  const opts = { cause: err, provider: "boxd", ...(status ? { status } : {}) };
  if (
    [7, 16].includes(grpc ?? -1) ||
    status === 401 ||
    status === 403 ||
    /AuthenticationError|PermissionDeniedError/.test(err.name)
  ) {
    return new SandboxError("Unauthorized", err.message, opts);
  }
  if (
    grpc === 5 ||
    status === 404 ||
    code === "ENOENT" ||
    /NotFoundError/.test(err.name)
  ) {
    return new SandboxError("NotFound", err.message, opts);
  }
  if (
    grpc === 6 ||
    grpc === 9 ||
    grpc === 10 ||
    status === 409 ||
    code === "EEXIST" ||
    err.name === "ConflictError"
  ) {
    return new SandboxError("Conflict", err.message, opts);
  }
  if (grpc === 8 || status === 429 || err.name === "RateLimitError") {
    return new SandboxError("QuotaExceeded", err.message, {
      ...opts,
      retryable: true,
    });
  }
  if (
    grpc === 1 ||
    grpc === 4 ||
    status === 408 ||
    status === 504 ||
    /timeout|timed out|deadline|cancelled|canceled/i.test(err.message) ||
    /AbortError|TimeoutError/.test(err.name)
  ) {
    return new SandboxError("Timeout", err.message, opts);
  }
  if (grpc === 3 || status === 400 || status === 422) {
    return new SandboxError("Validation", err.message, opts);
  }
  return new SandboxError("Provider", err.message, {
    ...opts,
    retryable: grpc === 14,
  });
}
const wrap = (e: unknown) => mapBoxdError(e) ?? SandboxError.wrap(e, "boxd");
export function mapBoxdStatus(status: string): SandboxState {
  switch (status) {
    case "pending":
    case "starting":
      return "creating";
    case "running":
    case "migrating":
      return "running";
    case "suspended":
    case "hibernated":
      return "paused";
    case "stopped":
      return "stopped";
    case "failed":
      return "error";
    case "destroyed":
      return "destroyed";
    default:
      return "unknown";
  }
}
function info(m: Machine): SandboxInfo {
  return {
    id: m.id,
    name: m.name,
    provider: "boxd",
    state: mapBoxdStatus(m.status),
    metadata: m.labels,
    ...(m.createdAt ? { createdAt: m.createdAt } : {}),
    ...(m.region ? { region: m.region } : {}),
    raw: m,
  };
}
function seconds(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    throw validation(
      "duration must be a positive finite number of milliseconds"
    );
  }
  return Math.ceil(ms / 1000);
}
export function boxdEgress(p: EgressPolicy): string[] {
  if (p.inject?.length || p.deny?.domains?.length || p.deny?.cidrs?.length) {
    throw validation(
      "boxd supports an egress allowlist, without deny rules or credential injection"
    );
  }
  if (p.mode === "allow-all") {
    if (p.domains?.length || p.cidrs?.length) {
      throw validation("allow-all cannot contain destinations");
    }
    return [];
  }
  if (p.mode === "block-all") {
    if (p.domains?.length || p.cidrs?.length) {
      throw validation("block-all cannot contain destinations");
    }
    return ["none"];
  }
  const entries = [...(p.domains ?? []), ...(p.cidrs ?? [])];
  if (
    !entries.length ||
    entries.some((x) => !x || x === "none" || x.includes("/"))
  ) {
    throw validation(
      "boxd allow-list needs hostnames or public IPv4 addresses, not CIDR ranges"
    );
  }
  return entries;
}
function size(
  r: ResolvedSandboxSpec["resources"]
): { vcpu: number; memory: string } | undefined {
  if (!r) {
    return undefined;
  }
  if (
    r.gpu !== undefined ||
    r.gpuCount !== undefined ||
    r.shmMB !== undefined
  ) {
    throw validation("boxd cannot set GPU or shared memory resources");
  }
  for (const n of [r.vcpus, r.memoryMB, r.diskMB]) {
    if (n !== undefined && (!Number.isFinite(n) || n <= 0)) {
      throw validation("resources must be positive finite numbers");
    }
  }
  if ((r.diskMB ?? 0) > 102_400) {
    throw validation("boxd disk is fixed at 100 GiB");
  }
  const cpu = [1, 2, 4, 8].find(
    (n) => n >= (r.vcpus ?? 0) && n * 4096 >= (r.memoryMB ?? 0)
  );
  if (!cpu) {
    throw validation("boxd supports at most 8 vCPU and 32 GiB RAM");
  }
  return r.vcpus === undefined && r.memoryMB === undefined
    ? undefined
    : { vcpu: cpu, memory: `${cpu * 4}G` };
}
export function boxdCreateParams(
  s: ResolvedSandboxSpec,
  opts: BoxdOptions
): MachineCreateParams {
  if (s.previewVisibility === "private") {
    throw validation("boxd previews are public");
  }
  if (s.fromSnapshot && (s.template || s.templateRef)) {
    throw validation("choose template or fromSnapshot");
  }
  if (s.templateRef && s.templateRef.provider !== "boxd") {
    throw validation("template belongs to another provider");
  }
  const snapshot =
    s.fromSnapshot ?? (s.templateRef ? s.templateRef.id : undefined);
  const image = snapshot ? undefined : (s.template ?? opts.image);
  const resources = size(s.resources);
  if (snapshot && (resources || s.volumes?.length)) {
    throw validation("snapshot restores inherit size and volumes");
  }
  const env = { ...s.env };
  const secrets: string[] = [];
  for (const secret of s.secrets ?? []) {
    if (secret.mode === "egress") {
      throw validation(
        "boxd cannot inject egress credentials through this adapter"
      );
    }
    if (secret.value === undefined) {
      if (secret.envVar && secret.envVar !== secret.name) {
        throw validation("stored boxd secrets cannot be renamed");
      }
      secrets.push(secret.name);
    } else {
      env[secret.envVar ?? secret.name] = secret.value;
    }
  }
  if (secrets.some((k) => Object.hasOwn(env, k))) {
    throw validation("a secret cannot also be in env");
  }
  const egress = s.network ? boxdEgress(s.network) : undefined;
  if (image && (egress || secrets.length)) {
    throw validation(
      "custom images cannot be combined with machine-spec egress or stored secrets; build a snapshot template first"
    );
  }
  const idle = s.lifecycle?.idleTimeoutMs;
  const onIdle = s.lifecycle?.onIdle ?? s.onIdle ?? "pause";
  if (s.lifecycle?.autoResume === false || onIdle === "stop") {
    throw validation(
      "boxd auto-wakes on traffic and supports idle pause or destroy, not idle stop"
    );
  }
  if (s.lifecycle?.onIdle !== undefined && idle === undefined) {
    throw validation("lifecycle.onIdle requires idleTimeoutMs");
  }
  const config: MachineConfig = {
    ...(idle === undefined
      ? {}
      : onIdle === "destroy"
        ? { autoDestroyTimeout: seconds(idle) }
        : { autoSuspendTimeout: seconds(idle) }),
    ...(s.ports?.length
      ? {
          proxies: s.ports.map((port) => {
            if (!Number.isInteger(port) || port < 1 || port > 65_535) {
              throw validation("invalid port");
            }
            return { name: `sbox-${port}`, port };
          }),
        }
      : {}),
    ...(s.volumes?.length
      ? {
          volumes: s.volumes.map((v) => {
            if (!v.id || !v.mountPath.startsWith("/")) {
              throw validation("volume needs an id and absolute mountPath");
            }
            return {
              diskId: v.id,
              mountPath: v.mountPath,
              readOnly: v.readOnly,
            };
          }),
        }
      : {}),
  };
  const maxAge = s.lifecycle?.maxAgeMs ?? s.ttlMs;
  const common = {
    name: s.name,
    org: opts.org,
    region: s.region ?? opts.region,
    config,
    ...(maxAge === undefined ? {} : { deleteAfter: seconds(maxAge) }),
  };
  if (image) {
    return {
      ...common,
      config: { ...config, ...resources },
      image,
      env,
      labels: { ...s.metadata },
    };
  }
  const spec: MachineSpec = {
    version: 1,
    labels: { ...s.metadata },
    ...(egress ? { egress } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(secrets.length ? { secrets } : {}),
    ...(resources ? { size: `${resources.vcpu}x${resources.vcpu * 4}` } : {}),
  };
  return snapshot
    ? { ...common, fromSnapshot: snapshot, spec }
    : { ...common, spec };
}
function fileInfo(e: FsEntry): FileInfo {
  return {
    path: e.path,
    type: e.isSymlink ? "symlink" : e.isDir ? "dir" : "file",
    size: e.size,
    mtime: e.mtime,
  };
}
function snapshotRef(s: Snapshot): SnapshotRef {
  return {
    id: s.id,
    name: s.name,
    provider: "boxd",
    includesMemory: true,
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    raw: s,
  };
}
function templateRef(s: Snapshot): TemplateRef {
  const match = /^sbox-([a-f0-9]{64})-(.+)$/.exec(s.name);
  const cacheKey = match?.[1];
  return {
    id: s.id,
    name: match?.[2] ?? s.name,
    provider: "boxd",
    ...(cacheKey ? { cacheKey } : {}),
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
    raw: s,
  };
}
function volumeInfo(d: Disk): VolumeInfo {
  return {
    id: d.id,
    name: d.name,
    sizeMB: d.sizeBytes / 1_048_576,
    ...(d.region ? { region: d.region } : {}),
    ...(d.createdAt ? { createdAt: d.createdAt } : {}),
    raw: d,
  };
}
async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  check(signal);
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(timeout());
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Create a provider; credentials fall back to the boxd environment. */
export function boxd(
  opts: BoxdOptions = {}
): SandboxProvider<BoxdCaps, BoxdRaw> {
  // The SDK falls back to `BOXD_BASE_URL`, then the deprecated `BOXD_API_URL`.
  assertSecureBaseUrl(
    opts.baseUrl ?? envValue("BOXD_BASE_URL") ?? envValue("BOXD_API_URL"),
    {
      allow: opts.allowInsecureBaseUrl,
      option: "baseUrl",
      provider: "boxd",
    }
  );
  if (opts.timeoutMs !== undefined) {
    seconds(opts.timeoutMs);
  }
  const clients = new Map<string, Promise<Boxd>>();
  const active = new Set<() => void>();
  const pending = new Set<Promise<unknown>>();
  const lifetime = new AbortController();
  function during<T>(
    operation: Promise<T>,
    ctx: CallContext,
    cleanup?: (value: T) => Promise<unknown>
  ): Promise<T> {
    let cancelled = false;
    let rejectAbort: (err: SandboxError) => void = () => {};
    const abort = () => {
      cancelled = true;
      rejectAbort(timeout());
    };
    const cancelledPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const tracked = operation.then(async (value) => {
      if (cancelled) {
        await cleanup?.(value);
        throw timeout();
      }
      return value;
    });
    pending.add(tracked);
    void tracked.then(
      () => pending.delete(tracked),
      () => pending.delete(tracked)
    );
    ctx.signal?.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    if (ctx.signal?.aborted || lifetime.signal.aborted) {
      abort();
    }
    return Promise.race([tracked, cancelledPromise]).finally(() => {
      ctx.signal?.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
    });
  }
  let disposed = false;
  async function client(region?: string): Promise<Boxd> {
    if (disposed) {
      throw validation("boxd provider is disposed");
    }
    const key = region ?? opts.region ?? "";
    let promise = clients.get(key);
    if (!promise) {
      const mod: Promise<Mod> = import("@boxd-sh/sdk");
      promise = mod.then(
        (m) =>
          new m.Boxd({
            apiKey: opts.apiKey,
            token: opts.token,
            baseURL: opts.baseUrl,
            region: key || undefined,
            timeout: opts.timeoutMs,
            maxRetries: 0,
          })
      );
      clients.set(key, promise);
    }
    return promise;
  }
  async function ready(
    c: Boxd,
    id: string,
    ctx: CallContext
  ): Promise<Machine> {
    const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
    for (;;) {
      check(ctx.signal);
      const m = await during(c.machines.get(id), ctx);
      check(ctx.signal);
      if (m.status === "failed" || m.status === "destroyed") {
        throw new SandboxError("Provider", `boxd machine entered ${m.status}`, {
          provider: "boxd",
        });
      }
      if (m.status === "running") {
        try {
          const probe = await during(
            c.machines.exec(id, {
              command: "true",
              timeout: Math.min(1000, opts.timeoutMs ?? 1000),
            }),
            ctx
          );
          if (probe.exitCode === 0) {
            return m;
          }
        } catch (err) {
          const code = wrap(err).code;
          if (
            ctx.signal?.aborted ||
            disposed ||
            code === "Unauthorized" ||
            code === "NotFound"
          ) {
            throw err;
          }
        }
      }
      if (Date.now() >= deadline) {
        throw timeout("boxd machine readiness timed out");
      }
      await pause(100, ctx.signal);
    }
  }
  async function capture(
    c: Boxd,
    id: string,
    name: string,
    ctx: CallContext
  ): Promise<Snapshot> {
    check(ctx.signal);
    const cleanup = async (
      created: Awaited<ReturnType<Boxd["snapshots"]["create"]>>
    ) => {
      // Saving over a name adds a version to an existing snapshot. Deleting
      // that id would also delete the caller's earlier captures.
      if (created.version === 1) {
        await c.snapshots.delete(created.id, { org: opts.org });
      }
    };
    const made = await during(c.snapshots.create(id, name), ctx, cleanup);
    try {
      const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
      for (;;) {
        check(ctx.signal);
        const snap = await during(
          c.snapshots.get(made.id, { org: opts.org }),
          ctx
        );
        if (
          snap.status === "ready" &&
          !snap.archived &&
          snap.version !== null &&
          snap.version >= made.version
        ) {
          return snap;
        }
        if (snap.status === "failed") {
          throw new SandboxError("Provider", "boxd snapshot capture failed", {
            provider: "boxd",
          });
        }
        if (Date.now() >= deadline) {
          throw timeout("boxd snapshot did not become ready");
        }
        await pause(100, ctx.signal);
      }
    } catch (err) {
      await cleanup(made);
      throw err;
    }
  }
  function run(
    c: Boxd,
    id: string,
    command: string,
    o: ExecOptions,
    ctx: CallContext,
    tty = false,
    geometry?: { cols?: number; rows?: number }
  ): {
    exec: DriverExec;
    stream: ExecStream;
    completion: Promise<number>;
    binary: AsyncIterable<Uint8Array>;
  } {
    check(ctx.signal);
    check(o.signal);
    if (o.user) {
      throw validation("boxd cannot select an exec user");
    }
    if (o.timeoutMs !== undefined) {
      seconds(o.timeoutMs);
    }
    if (disposed) {
      throw validation("boxd provider is disposed");
    }
    const stream = c.machines.streamExec(id, {
      command,
      cwd: o.cwd,
      env: o.env,
      tty,
      ...geometry,
      closeStdin: false,
    });
    const queue = new AsyncQueue<OutputEvent>();
    const binary = new AsyncQueue<Uint8Array>();
    let failure: SandboxError | undefined;
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (err?: SandboxError) => {
      if (ended) {
        return;
      }
      failure = err ?? timeout();
      // SDK 0.3.7 cancellation before the async dial completes never closes
      // its queues. Close them locally; do not leave readers or waiters behind.
      try {
        stream.close();
      } finally {
        stream.stdout.close();
        stream.stderr.close();
      }
    };
    const abort = () => cancel(timeout());
    ctx.signal?.addEventListener("abort", abort, { once: true });
    o.signal?.addEventListener("abort", abort, { once: true });
    active.add(abort);
    if (o.timeoutMs !== undefined) {
      timer = setTimeout(
        () => cancel(timeout("boxd exec timed out")),
        o.timeoutMs
      );
    }
    const pump = async (
      source: AsyncIterable<Uint8Array>,
      type: "stdout" | "stderr"
    ) => {
      const decoder = new TextDecoder();
      for await (const chunk of source) {
        if (tty) {
          binary.push(chunk);
        } else {
          const data = decoder.decode(chunk, { stream: true });
          if (data) {
            queue.push({ type, data });
          }
        }
      }
      const data = decoder.decode();
      if (data) {
        queue.push({ type, data });
      }
    };
    const completion = (async () => {
      try {
        await Promise.all([
          pump(stream.stdout, "stdout"),
          pump(stream.stderr, "stderr"),
        ]);
        if (failure) {
          throw wrap(failure);
        }
        const code = await stream.wait();
        queue.push({ type: "exit", exitCode: code });
        queue.close();
        binary.close();
        return code;
      } catch (err) {
        cancel(wrap(err));
        queue.fail(failure ?? wrap(err));
        binary.fail(failure ?? wrap(err));
        throw failure ?? wrap(err);
      } finally {
        ended = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", abort);
        o.signal?.removeEventListener("abort", abort);
        active.delete(abort);
      }
    })();
    void completion.catch(() => {});
    const exec: DriverExec = {
      // The SDK exposes no PID. Never invent a remote process identifier.
      pid: Promise.resolve(""),
      async kill(signal) {
        if (
          signal &&
          !["TERM", "SIGTERM", "KILL", "SIGKILL"].includes(signal)
        ) {
          throw validation(
            "boxd cancellation supports TERM followed by KILL only"
          );
        }
        cancel();
      },
      async writeStdin(data) {
        if (!ended) {
          stream.write(data);
        }
      },
      async closeStdin() {
        if (!ended) {
          stream.end();
        }
      },
      [Symbol.asyncIterator]: () => queue.iterator(),
    };
    return {
      exec,
      stream,
      completion,
      binary: { [Symbol.asyncIterator]: () => binary.iterator() },
    };
  }
  function handle(c: Boxd, machine: Machine): DriverHandle<BoxdRaw> {
    const id = machine.id;
    return {
      id,
      name: machine.name,
      raw: { client: c, machine },
      async getInfo(ctx) {
        check(ctx.signal);
        return info(await during(c.machines.get(id), ctx));
      },
      async destroy() {
        await c.machines.delete(id);
      },
      exec(command, o, ctx) {
        return run(c, id, command, o, ctx).exec;
      },
      readFile: (path) => c.machines.files.download(id, path),
      async writeFile(path, data) {
        await c.machines.files.upload(id, path, data);
      },
      async upload(path, body: FileBody) {
        const data =
          body instanceof Uint8Array
            ? body
            : new Uint8Array(await new Response(body).arrayBuffer());
        await c.machines.files.upload(id, path, data);
      },
      async download(path) {
        const data = await c.machines.files.download(id, path);
        return new ReadableStream({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        });
      },
      async listDir(path) {
        return (await c.machines.fs.list(id, path)).map((e) => ({
          ...fileInfo(e),
          name: e.name,
        }));
      },
      async stat(path) {
        return fileInfo(await c.machines.fs.stat(id, path));
      },
      async mkdir(path, recursive) {
        await (recursive
          ? c.machines.fs.mkdir(id, path)
          : c.machines.files.mkdir(id, path));
      },
      remove: (path, recursive) =>
        c.machines.fs.remove(id, path, { recursive }),
      rename: (from, to) => c.machines.files.rename(id, from, to),
      async setTimeout(ms) {
        await c.machines.setDeleteAfter(id, seconds(ms));
      },
      async stop() {
        await c.machines.stop(id);
      },
      async pause() {
        await c.machines.pause(id);
      },
      async resume(ctx) {
        const m = await c.machines.get(id);
        if (m.status === "hibernated") {
          await c.machines.wake(id);
        } else if (m.status === "stopped") {
          await c.machines.start(id);
        } else if (m.status === "suspended") {
          await c.machines.resume(id);
        }
        await ready(c, id, ctx);
      },
      async exposePort(port, o) {
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          throw validation("invalid port");
        }
        if (o.private) {
          throw validation("boxd previews are public");
        }
        const name = `sbox-${port}`;
        const existing = (await c.machines.proxies.list(id)).find(
          (p) => p.name === name
        );
        if (!existing) {
          await c.machines.proxies.create(id, name, port);
        }
        await c.machines.setBotProtection(id, "off");
        const m = await c.machines.get(id);
        return {
          url: `https://${name}.${m.name}.${m.access.domain}`,
          port,
          auth: { type: "public" },
        };
      },
      async unexposePort(port) {
        await c.machines.proxies.delete(id, `sbox-${port}`);
      },
      async listPorts() {
        return (await c.machines.proxies.list(id)).map((p) => ({
          url: `https://${p.name ? `${p.name}.` : ""}${p.machineName}.${p.domain}`,
          port: p.port,
          auth: { type: "public" as const },
        }));
      },
      async setEgressPolicy(p) {
        await c.machines.setEgressAllow(id, boxdEgress(p));
      },
      async createPty(o, ctx): Promise<DriverPty> {
        const r = run(c, id, o.cmd ?? "bash", o, ctx, true, o);
        return {
          id: globalThis.crypto.randomUUID(),
          output: r.binary,
          async write(data) {
            r.stream.write(data);
          },
          async resize(cols, rows) {
            r.stream.resize(cols, rows);
          },
          async kill() {
            await r.exec.kill();
          },
          wait: () => r.completion,
        };
      },
      async snapshot(o, ctx) {
        if (o.mode === "filesystem") {
          throw validation(
            "boxd snapshots include memory; filesystem-only capture is unavailable"
          );
        }
        return snapshotRef(
          await capture(
            c,
            id,
            o.name ?? `sbox-snapshot-${globalThis.crypto.randomUUID()}`,
            ctx
          )
        );
      },
      async listSnapshots() {
        return (await c.snapshots.list({ org: opts.org })).map(snapshotRef);
      },
      async deleteSnapshot(ref) {
        await c.snapshots.delete(ref, { org: opts.org });
      },
      async fork(count, ctx) {
        const children: DriverHandle<BoxdRaw>[] = [];
        try {
          for (let i = 0; i < count; i++) {
            check(ctx.signal);
            const m = await during(c.machines.fork(id), ctx, (late) =>
              c.machines.delete(late.id)
            );
            children.push(handle(c, m));
            await ready(c, m.id, ctx);
          }
          return children;
        } catch (err) {
          await Promise.allSettled(
            children.map((child) => c.machines.delete(child.id))
          );
          throw err;
        }
      },
    };
  }
  async function lookup(
    c: Boxd,
    name: string,
    ctx: CallContext
  ): Promise<Machine | undefined> {
    const matches = (
      await during(c.machines.list({ org: opts.org }), ctx)
    ).filter((m) => m.name === name);
    const m = matches.find(
      (x) => !["destroyed", "deleting", "destroying"].includes(x.status)
    );
    if (matches.length && !m) {
      throw new SandboxError(
        "Conflict",
        "boxd name belongs to a deleting machine",
        { provider: "boxd" }
      );
    }
    return m;
  }
  async function create(
    s: ResolvedSandboxSpec,
    ctx: CallContext,
    // getOrCreate() hands back an existing machine of that name on purpose.
    adoptNamed = false
  ): Promise<DriverHandle<BoxdRaw>> {
    check(ctx.signal);
    const params = boxdCreateParams(s, opts);
    const c = await client(s.region);
    check(ctx.signal);
    const key = ctx.idempotencyKey ?? s.idempotencyKey;
    // An unnamed create gets a name derived from its key, so a retry (or a
    // second process with the same key) finds its own machine. A caller-chosen
    // name is never adopted by a plain create: a machine already holding it
    // belongs to someone else, and returning it would let destroy() delete it.
    const derived = !params.name && !!key;
    if (derived && key) {
      const hash = new Uint8Array(
        await globalThis.crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(key)
        )
      );
      params.name = `sbox-${Array.from(hash, (x) =>
        x.toString(16).padStart(2, "0")
      )
        .join("")
        .slice(0, 24)}`;
    }
    // A retried create whose first attempt landed is also ours to adopt: had
    // the name been taken beforehand, attempt 1 would have failed with a
    // non-retryable Conflict and there would be no attempt 2.
    const adopt = derived || adoptNamed || ctx.attempt > 1;
    if (params.name && adopt) {
      const found = await lookup(c, params.name, ctx);
      if (found) {
        await ready(c, found.id, ctx);
        return handle(c, found);
      }
    }
    check(ctx.signal);
    let m: Machine;
    try {
      m = await during(c.machines.create(params), ctx, (late) =>
        c.machines.delete(late.id)
      );
    } catch (err) {
      if (params.name && adopt && wrap(err).code === "Conflict") {
        const found = await lookup(c, params.name, ctx);
        if (found) {
          await ready(c, found.id, ctx);
          return handle(c, found);
        }
      }
      throw err;
    }
    try {
      return handle(c, await ready(c, m.id, ctx));
    } catch (err) {
      // Keep the readiness error; a failed cleanup must not replace it.
      await c.machines.delete(m.id).catch(() => undefined);
      throw err;
    }
  }
  return {
    name: "boxd",
    capabilities: BOXD_CAPS,
    flags: {
      preservesMemoryOnPause: true,
      preservesDiskOnStop: true,
      perCommandEnvCwd: true,
      exitCodeNative: true,
      previewModel: "subdomain",
      previewBrowserAuth: false,
      resumeChangesId: false,
      templateSources: ["image", "snapshot"],
      // Machine names are unique (a duplicate is a Conflict), and an unnamed
      // create derives its name from the key, so a racing retry conflicts and
      // then adopts its own machine instead of making a twin.
      idempotency: "exact",
      limits: {
        // Whole seconds (`seconds()` rounds up) for auto-suspend/destroy and
        // delete-after.
        idleTimeoutStepMs: 1000,
        maxAgeStepMs: 1000,
        // Label rules from the @boxd-sh/sdk docs for `machines.updateLabels`:
        // keys 1-63 characters, values up to 256, at most 64 per machine.
        maxLabelKeyLength: 63,
        maxLabels: 64,
        maxLabelValueLength: 256,
      },
      // The four fixed machine sizes (`size()`), each with the fixed 100 GiB disk.
      sizes: {
        large: { diskMB: 102_400, memoryMB: 16_384, vcpus: 4 },
        medium: { diskMB: 102_400, memoryMB: 8192, vcpus: 2 },
        small: { diskMB: 102_400, memoryMB: 4096, vcpus: 1 },
        xlarge: { diskMB: 102_400, memoryMB: 32_768, vcpus: 8 },
      },
      specSupport: {
        // The smallest 1/2/4/8 vCPU tier with 4 GiB per vCPU that fits both.
        vcpus: "approximate",
        memoryMB: "approximate",
        // Fixed at 100 GiB: any request up to that gets the full disk; more throws.
        diskMB: "approximate",
        // size() throws on gpu, gpuCount and shmMB.
        gpu: "rejected",
        shmMB: "rejected",
        // Native timers, rounded up to whole seconds.
        idleTimeoutMs: "approximate",
        maxAgeMs: "approximate",
      },
    },
    mapError: mapBoxdError,
    create,
    async connect(id, ctx) {
      check(ctx.signal);
      const c = await client();
      const m = await during(c.machines.get(id), ctx);
      check(ctx.signal);
      return handle(c, m);
    },
    async getOrCreate(s, ctx) {
      boxdCreateParams(s, opts);
      check(ctx.signal);
      const c = await client(s.region);
      const found = await lookup(c, s.name, ctx);
      if (found) {
        return handle(c, found);
      }
      return create(s, ctx, true);
    },
    async *list(filter, ctx) {
      check(ctx.signal);
      const c = await client();
      if (
        filter?.limit !== undefined &&
        (!Number.isInteger(filter.limit) || filter.limit < 0)
      ) {
        throw validation("list limit must be a non-negative integer");
      }
      if (filter?.limit === 0) {
        return;
      }
      let count = 0;
      for (const m of await during(
        c.machines.list({ org: opts.org, labels: filter?.metadata }),
        ctx
      )) {
        check(ctx.signal);
        const item = info(m);
        if (
          m.status === "destroyed" ||
          (filter?.state && item.state !== filter.state) ||
          !Object.entries(filter?.metadata ?? {}).every(
            ([k, v]) => m.labels[k] === v
          )
        ) {
          continue;
        }
        yield item;
        count++;
        if (filter?.limit !== undefined && count >= filter.limit) {
          return;
        }
      }
    },
    async verify(ctx) {
      check(ctx.signal);
      try {
        await during((await client()).machines.list({ org: opts.org }), ctx);
        check(ctx.signal);
        return undefined;
      } catch (err) {
        throw wrap(err);
      }
    },
    templates: {
      async build(s, o, ctx) {
        const signal = o.signal ?? ctx.signal;
        const buildCtx = { ...ctx, signal };
        check(signal);
        validateTemplate(s);
        o.onEvent({
          type: "status",
          status: "building",
          message: "Capturing a boxd machine as a memory and disk template",
        });
        const name = `sbox-${s.cacheKey}-${s.name}`;
        const h = await create(
          {
            ...(s.source.snapshot
              ? { fromSnapshot: s.source.snapshot }
              : { template: s.source.image }),
            resources: s.resources,
            env: s.env,
          },
          buildCtx
        );
        try {
          if (s.readyCmd) {
            const exec = h.exec(
              s.readyCmd,
              { cwd: s.workdir, user: s.user },
              buildCtx
            );
            let code: number | undefined;
            for await (const event of exec) {
              if (event.type === "exit") {
                code = event.exitCode;
              } else {
                o.onEvent({
                  type: "log",
                  line: event.data,
                  stream: event.type,
                });
              }
            }
            if (code !== 0) {
              throw validation(`template setup exited ${code}`);
            }
          }
          const c = h.raw.client;
          return {
            ...templateRef(await capture(c, h.id, name, buildCtx)),
            cacheKey: s.cacheKey,
            name: s.name,
          };
        } finally {
          await h.raw.client.machines.delete(h.id);
        }
      },
      async lookup(id) {
        const c = await client();
        const snaps = await c.snapshots.list({ org: opts.org });
        const s = snaps.find(
          (x) =>
            x.status === "ready" &&
            !x.archived &&
            (x.id === id ||
              x.name === id ||
              x.name.startsWith(`sbox-${id}-`) ||
              templateRef(x).name === id)
        );
        return s ? templateRef(s) : undefined;
      },
      async *list() {
        for (const s of await (
          await client()
        ).snapshots.list({ org: opts.org })) {
          if (
            s.status === "ready" &&
            !s.archived &&
            s.name.startsWith("sbox-")
          ) {
            yield templateRef(s);
          }
        }
      },
      async delete(id) {
        await (await client()).snapshots.delete(id, { org: opts.org });
      },
    },
    volumes: {
      async create(s, ctx) {
        check(ctx.signal);
        const c = await client(s.region);
        if (
          !s.name ||
          (s.sizeMB !== undefined &&
            (!Number.isFinite(s.sizeMB) || s.sizeMB <= 0))
        ) {
          throw validation("volume needs a name and positive finite sizeMB");
        }
        const d = await during(
          c.disks.create(s.name, (s.sizeMB ?? 1024) * 1_048_576),
          ctx,
          (late) => c.disks.delete(late.id)
        );
        try {
          const deadline = Date.now() + (opts.timeoutMs ?? 90_000);
          for (;;) {
            const all = await during(c.disks.list(), ctx);
            const found = all.find((x) => x.id === d.id);
            if (found?.status === "ready") {
              return volumeInfo(found);
            }
            if (found?.status === "destroyed") {
              throw new SandboxError(
                "Provider",
                "created boxd disk was destroyed",
                { provider: "boxd" }
              );
            }
            if (Date.now() >= deadline) {
              throw timeout("boxd disk did not become ready");
            }
            await pause(100, ctx.signal);
          }
        } catch (err) {
          await c.disks.delete(d.id);
          throw err;
        }
      },
      async get(id) {
        const d = (await (await client()).disks.list()).find(
          (x) => x.id === id || x.name === id
        );
        return d ? volumeInfo(d) : undefined;
      },
      async *list() {
        for (const d of await (await client()).disks.list()) {
          yield volumeInfo(d);
        }
      },
      async delete(id) {
        await (await client()).disks.delete(id);
      },
    },
    async dispose() {
      disposed = true;
      lifetime.abort();
      for (const cancel of active) {
        cancel();
      }
      await Promise.allSettled([...pending]);
      await Promise.allSettled(
        [...clients.values()].map(async (p) => (await p).close())
      );
    },
  };
}
function validateTemplate(s: TemplateSpec): void {
  if (
    (typeof s.source.image === "string") ===
      (typeof s.source.snapshot === "string") ||
    (s.source.image !== undefined && !s.source.image.trim()) ||
    (s.source.snapshot !== undefined && !s.source.snapshot.trim())
  ) {
    throw validation(
      "boxd templates require exactly one non-empty image or snapshot source"
    );
  }
  if (
    s.source.dockerfile !== undefined ||
    ("registryAuth" in s.source && s.source.registryAuth) ||
    s.user ||
    s.workdir ||
    s.startCmd
  ) {
    throw validation(
      "boxd templates accept public image or snapshot sources; user, workdir, startCmd and registry auth are unavailable"
    );
  }
}
