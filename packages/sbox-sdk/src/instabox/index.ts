/** Instabox 0.11: foreground streams are separate; background output is merged. */
import type {
  CommandHandle,
  CommandOptions,
  CommandResult,
  ConnectionOptions,
  MachineState,
  PublicPort,
  Sandbox,
  SandboxInfo as NativeInfo,
  SandboxOpts,
  Snapshot,
} from "@insforge/instabox-sdk";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  buildExecCommand,
  envValue,
  SandboxError,
  shellQuote,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverProcess,
  ExecOptions,
  FileBody,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
} from "../adapter/index.js";

export interface InstaboxOptions extends Omit<ConnectionOptions, "fetch"> {
  /** Default template ID or private snapshot name/ID. */
  template?: string;
  /** Account Vault delivery is enabled by the SDK by default. Set false for untrusted workloads. */
  vault?: boolean;
  queue?: SandboxOpts["queue"];
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
}

export const INSTABOX_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "unsupported",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "emulated",
  gpu: "native",
  killProcess: "native",
  list: "native",
  metrics: "native",
  pause: "native",
  privatePreview: "native",
  proxiedFetch: "unsupported",
  pty: "unsupported",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native",
  ssh: "native",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "native",
  streaming: "native",
  templateBuild: "unsupported",
  volumes: "unsupported",
} as const satisfies CapabilityMap;
export type InstaboxCaps = typeof INSTABOX_CAPS;
export type InstaboxRaw = Sandbox;

const INSTABOX_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  // The SDK sends stdin in the exec request, or stages it as a temp file.
  stdinNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: true,
  preservesMemoryOnPause: true,
  previewModel: "subdomain",
  previewBrowserAuth: true,
  resumeChangesId: false,
  templateSources: [],
  // The core's key is sent as the machine-create Idempotency-Key, which the
  // API honours server-side, and the body (incl. a name derived from the key)
  // is identical on every retry, so a retry gets the first machine back.
  idempotency: "exact",
  // No limits are enforced client-side; the server validates metadata keys
  // and idle times (2 min to 24 h, or 0 for never).
  specSupport: {
    // Rounded up to whole GiB of the persistent /data disk.
    diskMB: "approximate",
    // Passed through as `TYPE[:COUNT]`.
    gpu: "exact",
    // Passed as whole seconds; fractional seconds are rejected.
    idleTimeoutMs: "exact",
    // Instabox retired lifetime timeouts; create() throws.
    maxAgeMs: "rejected",
    // vcpus/memoryMB go through as given (both or neither). Fixed-size
    // services such as api.instabox.sh refuse them (spec_not_allowed).
    memoryMB: "exact",
    shmMB: "rejected",
    vcpus: "exact",
  },
};

type Mod = typeof import("@insforge/instabox-sdk");
let modulePromise: Promise<Mod> | undefined;
const load = () => (modulePromise ??= import("@insforge/instabox-sdk"));
const provider = "instabox";
const validation = (message: string) =>
  new SandboxError("Validation", message, { provider });

export function mapInstaboxError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!(error instanceof Error)) return undefined;
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  const code =
    "code" in error && typeof error.code === "string" ? error.code : "";
  const init = { cause: error, provider, status };
  if (error.name === "AbortError" || code === "aborted") {
    return new SandboxError("Timeout", error.message, {
      ...init,
      aborted: true,
    });
  }
  if (
    error.name === "InstaboxTimeoutError" ||
    error.name === "TimeoutError" ||
    status === 408 ||
    status === 504 ||
    /timeout|timed_out/.test(code)
  ) {
    return new SandboxError("Timeout", error.message, init);
  }
  // The SDK classifies plan limits as quota even when the HTTP status is 400/403.
  if (
    error.name === "InstaboxQuotaError" ||
    status === 402 ||
    status === 429 ||
    /quota|rate_limit|concurrency_limit|credit_exhausted|spec_not_allowed|template_(?:not_allowed|limit|job_only)|spend_limit|subscription_required|payment_/.test(
      code
    )
  ) {
    // Only rate and concurrency limits clear by waiting; a plan limit
    // (spec_not_allowed, template_not_allowed, credit_exhausted...) does not.
    return new SandboxError("QuotaExceeded", error.message, {
      ...init,
      retryable:
        status === 429 ||
        code === "rate_limited" ||
        code === "concurrency_limit",
    });
  }
  if (
    status === 401 ||
    status === 403 ||
    error.name === "InstaboxAuthError" ||
    code === "missing_api_key"
  )
    return new SandboxError("Unauthorized", error.message, init);
  if (status === 404 || code === "not_found")
    return new SandboxError("NotFound", error.message, init);
  if (status === 409) return new SandboxError("Conflict", error.message, init);
  if (
    status === 400 ||
    status === 422 ||
    /^(?:retired_option|bad_request|unknown_field|file_too_large|ambiguous_snapshot)$/.test(
      code
    )
  )
    return new SandboxError("Validation", error.message, init);
  if (status !== undefined || error.name.startsWith("Instabox")) {
    return new SandboxError("Provider", error.message, {
      ...init,
      retryable: "retryable" in error && error.retryable === true,
    });
  }
  return undefined;
}
const wrap = (error: unknown) =>
  mapInstaboxError(error) ?? SandboxError.wrap(error, provider);

export function mapInstaboxState(state: MachineState): SandboxState {
  switch (state) {
    case "creating":
    case "starting":
    case "resuming":
      return "creating";
    case "running":
      return "running";
    case "stopping":
    case "suspending":
      return "suspending";
    case "suspended":
      return "paused";
    case "stopped":
      return "stopped";
    case "deleting":
    case "deleted":
      return "destroyed";
    case "error":
      return "error";
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
function info(i: NativeInfo): SandboxInfo {
  return {
    id: i.sandboxId,
    name: i.name,
    provider,
    state: mapInstaboxState(i.state),
    metadata: i.metadata,
    createdAt: i.startedAt,
    raw: i,
  };
}
function snapshotRef(s: Snapshot): SnapshotRef {
  return {
    id: s.id,
    name: s.name,
    provider,
    createdAt: new Date(s.createdAt),
    includesMemory: false,
    raw: s,
  };
}

/** Validate unsupported requests before creating a billable machine. */
export function toInstaboxOptions(spec: ResolvedSandboxSpec): SandboxOpts {
  if (spec.templateRef && spec.templateRef.provider !== provider)
    throw validation("templateRef belongs to another provider");
  if (spec.fromSnapshot && (spec.template || spec.templateRef))
    throw validation("choose a template or fromSnapshot");
  if (spec.region) throw validation("Instabox SDK has no region selection");
  if (spec.volumes?.length)
    throw validation("Instabox SDK has no volume mounts");
  const n = spec.network;
  if (
    n &&
    (n.mode !== "allow-all" ||
      n.domains?.length ||
      n.cidrs?.length ||
      n.deny ||
      n.inject?.length)
  )
    throw validation("Instabox SDK has no egress policy controls");
  const lifecycle = spec.lifecycle;
  if (lifecycle?.maxAgeMs !== undefined || spec.ttlMs !== undefined)
    throw validation(
      "Instabox lifetime timeouts were retired; maxAgeMs/ttlMs cannot be honored"
    );
  if (
    (lifecycle?.onIdle && lifecycle.onIdle !== "pause") ||
    (spec.onIdle && spec.onIdle !== "pause")
  )
    throw validation("Instabox idle behavior is pause only");
  if (lifecycle?.autoResume === false)
    throw validation(
      "Instabox automatically resumes idle-paused machines; autoResume:false is unsupported"
    );
  if (
    lifecycle?.idleTimeoutMs !== undefined &&
    (!Number.isInteger(lifecycle.idleTimeoutMs) ||
      lifecycle.idleTimeoutMs < 0 ||
      lifecycle.idleTimeoutMs % 1000 !== 0)
  )
    throw validation(
      "idleTimeoutMs must be nonnegative whole seconds; plan limits apply"
    );
  const r = spec.resources;
  if (r?.shmMB !== undefined) throw validation("Instabox SDK cannot set shmMB");
  if ((r?.vcpus === undefined) !== (r?.memoryMB === undefined))
    throw validation(
      "Instabox sizes require both vcpus and memoryMB; plan limits apply"
    );
  for (const value of [r?.vcpus, r?.memoryMB, r?.diskMB, r?.gpuCount]) {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0))
      throw validation("resources must be positive integers");
  }
  if (r?.gpuCount !== undefined && !r.gpu)
    throw validation("gpuCount requires gpu");
  if (r?.gpuCount !== undefined && r.gpu?.includes(":"))
    throw validation(
      "use gpu type plus gpuCount, not both a suffix and gpuCount"
    );
  const envs = { ...spec.env };
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress" || secret.value === undefined)
      throw validation(
        "Instabox adapter accepts inline env secrets only; use raw() for Vault"
      );
    envs[secret.envVar ?? secret.name] = secret.value;
  }
  return {
    name: spec.name,
    metadata: spec.metadata,
    envs,
    autoSuspendMs: lifecycle?.idleTimeoutMs,
    vcpus: r?.vcpus,
    memMiB: r?.memoryMB,
    // diskMB denotes the persistent /data disk, rounded up to whole GiB.
    diskGiB: r?.diskMB === undefined ? undefined : Math.ceil(r.diskMB / 1024),
    gpu: r?.gpu
      ? `${r.gpu}${r.gpuCount === undefined ? "" : `:${r.gpuCount}`}`
      : undefined,
  };
}

async function stdinBytes(
  body: FileBody | undefined
): Promise<string | Uint8Array | undefined> {
  if (!(body instanceof ReadableStream)) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}
function commandOptions(opts: ExecOptions): CommandOptions {
  if (opts.user)
    throw validation(
      "Instabox exec has no user option; use sudo in the command"
    );
  return { cwd: opts.cwd, envs: opts.env, timeoutMs: opts.timeoutMs };
}
function checkSignal(signal?: string): void {
  if (signal && signal !== "SIGTERM" && signal !== "TERM")
    throw validation("Instabox supports SIGTERM only");
}
function preview(p: PublicPort): Preview {
  if (p.access === "public")
    return { port: p.port, url: p.url, auth: { type: "public" } };
  if (!p.token)
    throw new SandboxError(
      "Conflict",
      "Private port token is unavailable; unexpose it explicitly before creating a new private preview",
      { provider }
    );
  return {
    port: p.port,
    url: p.url,
    auth: { type: "query", param: "_token", token: p.token },
  };
}

export function instabox(
  options: InstaboxOptions = {}
): SandboxProvider<InstaboxCaps, InstaboxRaw> {
  // The SDK defaults `apiUrl` to `INSTABOX_API_URL` (then its hosted default).
  assertSecureBaseUrl(options.apiUrl ?? envValue("INSTABOX_API_URL"), {
    allow: options.allowInsecureBaseUrl,
    option: "apiUrl",
    provider,
  });
  function connection(ctx: CallContext, key?: string): ConnectionOptions {
    const {
      template: _template,
      vault: _vault,
      queue: _queue,
      ...opts
    } = options;
    return {
      ...opts,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        // SDK generates its own key per mutation. Override only machine creation,
        // so core retries reuse the same key without affecting other mutations.
        // endsWith: apiUrl may carry a base path (self-hosted behind a proxy).
        if (
          key &&
          req.method === "POST" &&
          new URL(req.url).pathname.endsWith("/v1/machines")
        )
          req.headers.set("Idempotency-Key", key);
        return ctx.fetch(req);
      },
    };
  }
  async function create(
    spec: ResolvedSandboxSpec,
    ctx: CallContext,
    vault = options.vault
  ): Promise<DriverHandle<Sandbox>> {
    const mapped = toInstaboxOptions(spec);
    ctx.signal?.throwIfAborted();
    const mod = await load();
    const template =
      spec.fromSnapshot ??
      spec.template ??
      spec.templateRef?.id ??
      options.template;
    const key = ctx.idempotencyKey ?? spec.idempotencyKey;
    if (key && !mapped.name) {
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
      );
      mapped.name = `sbox-${Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    }
    const opts = {
      ...connection(ctx, key),
      ...mapped,
      vault,
      queue: options.queue,
    };
    const native = template
      ? await mod.Sandbox.create(template, opts)
      : await mod.Sandbox.create(opts);
    try {
      const h = handle(
        native,
        ctx,
        mapped.envs,
        spec.previewVisibility === "private"
      );
      for (const port of spec.ports ?? []) await h.exposePort!(port, {}, ctx);
      return h;
    } catch (error) {
      await native.kill().catch(() => undefined);
      throw wrap(error);
    }
  }
  function handle(
    native: Sandbox,
    creationCtx: CallContext,
    envs?: Record<string, string>,
    privateByDefault = false
  ): DriverHandle<Sandbox> {
    const processes = new Map<
      string,
      { command: string; process: DriverProcess }
    >();
    const ports = new Map<number, Preview>();
    function foreground(
      cmd: string,
      opts: ExecOptions,
      ctx: CallContext
    ): DriverExec {
      const mapped = commandOptions(opts);
      const queue = new AsyncQueue<OutputEvent>();
      const ac = new AbortController();
      const signal = opts.signal ?? ctx.signal;
      const abort = () => ac.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      void (async () => {
        try {
          ac.signal.throwIfAborted();
          const stdin = await stdinBytes(opts.stdin);
          ac.signal.throwIfAborted();
          let result: CommandResult;
          try {
            result = await native.commands.run(cmd, {
              ...mapped,
              background: false,
              stdin,
              signal: ac.signal,
              onStdout: (data) => queue.push({ type: "stdout", data }),
              onStderr: (data) => queue.push({ type: "stderr", data }),
            });
          } catch (error) {
            const mod = await load();
            if (!(error instanceof mod.CommandExitError)) throw error;
            result = error;
          }
          if (result.timedOut)
            throw new SandboxError("Timeout", "Instabox command timed out", {
              provider,
            });
          queue.push({ type: "exit", exitCode: result.exitCode });
          queue.close();
        } catch (error) {
          queue.fail(wrap(error));
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      })();
      return {
        // Foreground exec does not expose a PID in this SDK.
        pid: Promise.resolve(""),
        async kill(signalName) {
          checkSignal(signalName);
          ac.abort();
        },
        [Symbol.asyncIterator]: () => queue.iterator(),
      };
    }
    const h: DriverHandle<Sandbox> = {
      id: native.sandboxId,
      raw: native,
      getInfo: async () => info(await native.getInfo()),
      destroy: async () => {
        await native.kill();
      },
      stop: () => native.stop(),
      pause: () => native.pause(),
      resume: () => native.resume({ queue: options.queue }),
      exec: foreground,
      async spawn(cmd, opts, ctx) {
        const mapped = commandOptions(opts);
        const signal = opts.signal ?? ctx.signal;
        signal?.throwIfAborted();
        // With `stdinNative` the core hands stdin over, but native background
        // jobs take none: pipe it through the shell as the core would.
        const command =
          opts.stdin === undefined
            ? cmd
            : buildExecCommand(
                cmd,
                { stdin: await stdinBytes(opts.stdin) },
                { exitCodeNative: true, perCommandEnvCwd: true }
              ).command;
        signal?.throwIfAborted();
        const job: CommandHandle = await native.commands.run(command, {
          ...mapped,
          background: true,
          signal,
        });
        const queue = new AsyncQueue<OutputEvent>();
        const process: DriverProcess = {
          id: String(job.pid),
          pid: Promise.resolve(String(job.pid)),
          async kill(signalName) {
            checkSignal(signalName);
            await job.kill();
          },
          [Symbol.asyncIterator]: () => queue.iterator(),
        };
        processes.set(String(job.pid), { command: cmd, process });
        void (async () => {
          try {
            let result: CommandResult;
            try {
              result = await job.wait({
                signal,
                timeoutMs: opts.timeoutMs,
                onStdout: (data) => queue.push({ type: "stdout", data }),
              });
            } catch (error) {
              const mod = await load();
              if (!(error instanceof mod.CommandExitError)) throw error;
              result = error;
            }
            queue.push({ type: "exit", exitCode: result.exitCode });
            queue.close();
          } catch (error) {
            const mappedError = wrap(error);
            if (mappedError.aborted || mappedError.timedOut)
              await job.kill().catch(() => undefined);
            queue.fail(mappedError);
          } finally {
            processes.delete(String(job.pid));
          }
        })();
        return process;
      },
      async killProcess(id, signal) {
        const entry = processes.get(id);
        if (!entry)
          throw new SandboxError(
            "NotFound",
            "Process is not owned by this handle",
            { provider }
          );
        await entry.process.kill(signal);
      },
      listProcesses: () =>
        [...processes].map(([id, p]) => ({ id, cmd: p.command })),
      readFile: (path) =>
        native.files.read(path, { format: "bytes", maxBytes: 5 * 1024 ** 3 }),
      writeFile: async (path, data, ctx) => {
        await native.files.write(path, data, { signal: ctx.signal });
      },
      listDir: async (path) =>
        (await native.files.list(path)).map((e) => ({
          name: e.name,
          path: e.path,
          type: e.type,
        })),
      // Native remove is recursive; leave nonrecursive removal to the core shell fallback.
      upload: async (path, data, ctx) => {
        await native.files.write(path, data, { signal: ctx.signal });
      },
      download: (path, ctx) =>
        native.files.readStream(path, { signal: ctx.signal }),
      async exposePort(port, opts) {
        const access = opts.private || privateByDefault ? "private" : "public";
        const existing = ports.get(port);
        if (
          existing &&
          (existing.auth?.type === "public") === (access === "public")
        )
          return existing;
        const published = await native.ports.list();
        const previous = published.find((p) => p.port === port);
        if (previous?.access === "private" && access === "private")
          throw new SandboxError(
            "Conflict",
            "Private port token is unavailable; unexpose it explicitly first",
            { provider }
          );
        const result = preview(await native.ports.publish(port, { access }));
        ports.set(port, result);
        return result;
      },
      async unexposePort(port) {
        await native.ports.unpublish(port);
        ports.delete(port);
      },
      async listPorts() {
        const published = await native.ports.list();
        return published.flatMap((p) => {
          if (p.access === "public") return [preview(p)];
          const cached = ports.get(p.port);
          return cached?.auth?.type === "query" ? [cached] : [];
        });
      },
      async getMetrics() {
        const samples = await native.getMetrics();
        const sample = samples.at(-1);
        if (!sample)
          throw new SandboxError(
            "Provider",
            "No Instabox metrics sample available yet",
            { provider, retryable: true }
          );
        return {
          timestamp: sample.timestamp,
          cpuPercent: sample.cpuUsedPct,
          memoryUsedMB: sample.memUsed / 1024 ** 2,
          memoryTotalMB: sample.memTotal / 1024 ** 2,
          diskUsedMB:
            sample.diskUsed === undefined
              ? undefined
              : sample.diskUsed / 1024 ** 2,
          diskTotalMB: sample.diskTotal / 1024 ** 2,
          raw: sample,
        };
      },
      async createSsh() {
        const { generateKeyPairSync } = await import("node:crypto");
        const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const jwk = keys.publicKey.export({ format: "jwk" });
        if (!jwk.e || !jwk.n)
          throw new SandboxError(
            "Provider",
            "Could not export SSH public key",
            { provider }
          );
        const field = (b: Buffer) => {
          const len = Buffer.alloc(4);
          len.writeUInt32BE(b.length);
          return Buffer.concat([len, b]);
        };
        const integer = (s: string) => {
          const b = Buffer.from(s, "base64url");
          return field(b[0]! >= 128 ? Buffer.concat([Buffer.from([0]), b]) : b);
        };
        const publicKey = `ssh-rsa ${Buffer.concat([field(Buffer.from("ssh-rsa")), integer(jwk.e), integer(jwk.n)]).toString("base64")}`;
        const credentials = await native.sshCredentials(publicKey);
        return {
          host: credentials.host,
          port: credentials.port,
          user: credentials.username,
          privateKey: keys.privateKey
            .export({ format: "pem", type: "pkcs1" })
            .toString(),
          certificate: credentials.certificate,
          knownHosts: credentials.knownHostsLine,
          expiresAt: credentials.expiresAt,
          command: `ssh -p ${credentials.port} -i ./instabox-key -o CertificateFile=./instabox-key-cert.pub -o UserKnownHostsFile=./instabox-known-hosts ${shellQuote(`${credentials.username}@${credentials.host}`)}`,
        };
      },
      async snapshot(opts) {
        if (opts.mode === "memory")
          throw validation(
            "Instabox snapshots contain filesystem only; use pause to preserve memory"
          );
        return snapshotRef(
          await native.createSnapshot({
            name: opts.name ?? `sbox-${crypto.randomUUID()}`,
          })
        );
      },
      listSnapshots: async (ctx) =>
        (await (await load()).Sandbox.listSnapshots(connection(ctx)))
          .filter((s) => s.sourceMachineId === native.sandboxId)
          .map(snapshotRef),
      deleteSnapshot: async (id, ctx) => {
        await (await load()).Sandbox.deleteSnapshot(id, connection(ctx));
      },
      async fork(count, ctx) {
        if (!Number.isInteger(count) || count < 1)
          throw validation("fork count must be a positive integer");
        const snap = await native.createSnapshot({
          name: `sbox-fork-${crypto.randomUUID()}`,
        });
        const children: DriverHandle<Sandbox>[] = [];
        try {
          // The 0.11 SDK has no native fork. Snapshot + create copies disks only.
          const current = await native.getInfo();
          for (let i = 0; i < count; i++)
            children.push(
              await create(
                {
                  fromSnapshot: snap.id,
                  metadata: current.metadata,
                  env: envs,
                  resources: {
                    vcpus: current.machine.spec.vcpus,
                    memoryMB: current.machine.spec.memMiB,
                    diskMB: current.machine.spec.persistentDiskGiB * 1024,
                    gpu: current.gpu?.type,
                    gpuCount: current.gpu?.count,
                  },
                  lifecycle: { idleTimeoutMs: current.autoSuspendMs ?? 0 },
                  previewVisibility: privateByDefault ? "private" : "public",
                },
                { ...ctx, idempotencyKey: `sbox-fork-${snap.id}-${i}` },
                current.vault
              )
            );
          await (await load()).Sandbox.deleteSnapshot(snap.id, connection(ctx));
          return children;
        } catch (error) {
          await Promise.allSettled(
            children.map((child) => child.destroy(creationCtx))
          );
          await (
            await load()
          ).Sandbox.deleteSnapshot(snap.id, connection(ctx)).catch(
            () => undefined
          );
          throw error;
        }
      },
    };
    return h;
  }
  return {
    name: provider,
    capabilities: INSTABOX_CAPS,
    flags: INSTABOX_FLAGS,
    mapError: mapInstaboxError,
    create,
    async connect(id, ctx) {
      return handle(
        await (
          await load()
        ).Sandbox.connect(id, { ...connection(ctx), resume: false }),
        ctx
      );
    },
    async *list(filter, ctx) {
      if (filter?.limit !== undefined && filter.limit <= 0) return;
      const rows = await (
        await load()
      ).Sandbox.list({ ...connection(ctx), metadata: filter?.metadata });
      let emitted = 0;
      for (const row of rows) {
        const mapped = info(row);
        if (filter?.state && mapped.state !== filter.state) continue;
        if (
          filter?.metadata &&
          !Object.entries(filter.metadata).every(
            ([k, v]) => row.metadata[k] === v
          )
        )
          continue;
        yield mapped;
        if (++emitted >= (filter?.limit ?? Infinity)) return;
      }
    },
    async verify(ctx) {
      await (await load()).Sandbox.list(connection(ctx));
      return undefined;
    },
  };
}
