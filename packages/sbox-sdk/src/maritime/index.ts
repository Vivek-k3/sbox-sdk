import type {
  CreateEphemeralSandboxParams,
  CreateTemplateParams,
  NetworkPolicy,
  Sandbox as NativeSandbox,
  SandboxData,
  SandboxTemplate,
  SavedSnapshot,
} from "maritime-sdk";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  baseCapabilities,
  defaultFlags,
  defineProvider,
  envValue,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverHandle,
  DriverProcess,
  EgressPolicy,
  ExecOptions,
  OutputEvent,
  ResolvedSandboxSpec,
  ResourceSpec,
  SandboxInfo,
  SandboxState,
  TemplateRef,
  TemplateSpec,
} from "../adapter/index.js";

type Mod = typeof import("maritime-sdk");
type Client = InstanceType<Mod["Maritime"]>;
export type MaritimeRaw = NativeSandbox;

export interface MaritimeOptions {
  /** Defaults to MARITIME_API_KEY. Needs sandboxes or manage scope. */
  apiKey?: string;
  /** Defaults to MARITIME_API_URL or https://api.maritime.sh. */
  baseUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  /** Native running-time limit, 5-1440 whole minutes. Restarts after resume. */
  timeLimitMinutes?: CreateEphemeralSandboxParams["timeLimitMinutes"];
}

export const MARITIME_CAPS = {
  ...baseCapabilities(),
  background: "native",
  codeInterpreter: "native",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "native",
  killProcess: "native",
  list: "native",
  metrics: "native",
  pause: "native",
  privatePreview: "native",
  setTimeout: "native",
  snapshot: "native",
  statefulKernel: "native",
  streaming: "emulated",
  templateBuild: "native",
  // Keep unsupported levels literal for type-level gating.
  fork: "unsupported",
  gpu: "unsupported",
  proxiedFetch: "unsupported",
  pty: "unsupported",
  region: "unsupported",
  secretsVault: "unsupported",
  ssh: "unsupported",
  stdin: "unsupported",
  stop: "unsupported",
  volumes: "unsupported",
} as const satisfies CapabilityMap;
export type MaritimeCaps = typeof MARITIME_CAPS;

export const MARITIME_FLAGS = defaultFlags({
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesMemoryOnPause: true,
  previewBrowserAuth: true,
  previewModel: "subdomain",
  templateSources: ["dockerfile", "image"],
  // createEphemeral always sends an Idempotency-Key (the core's key, or a
  // random one for getOrCreate) and the server replays the same VM for it. A
  // live `name` is also unique: creating it again returns the existing VM.
  idempotency: "exact",
  specSupport: {
    // vcpus, memoryMB and diskMB are applied as given. Values off the native
    // grid (fractional vCPUs, memory/disk not in whole GiB) throw Validation.
    // shmMB and GPU requests throw Validation in resources().
    gpu: "rejected",
    shmMB: "rejected",
    // Whole minutes only (1-60); anything else throws Validation.
    idleTimeoutMs: "exact",
    // toMaritimeSpec() throws for maxAgeMs and ttlMs: Maritime's running-time
    // limit restarts after resume, so it is not an absolute deadline.
    maxAgeMs: "rejected",
  },
});

function validation(message: string): SandboxError {
  return new SandboxError("Validation", message, { provider: "maritime" });
}

export function mapMaritimeError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!error || typeof error !== "object") return undefined;
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  const code =
    "code" in error && typeof error.code === "string" ? error.code : "";
  const message = error instanceof Error ? error.message : String(error);
  const init = { cause: error, provider: "maritime", status };
  if (
    status === 401 ||
    status === 403 ||
    ["unauthenticated", "scope_missing"].includes(code)
  )
    return new SandboxError("Unauthorized", message, init);
  if (status === 404 || code.endsWith("_not_found"))
    return new SandboxError("NotFound", message, init);
  if (
    status === 402 ||
    status === 429 ||
    [
      "plan_required",
      "concurrency_limit",
      "out_of_capacity",
      "no_ready_machine",
    ].includes(code)
  )
    return new SandboxError("QuotaExceeded", message, {
      ...init,
      retryable: true,
    });
  if (
    status === 409 ||
    [
      "idempotency_conflict",
      "snapshot_exists",
      "invalid_state",
      "sandbox_starting",
      "sandbox_paused",
      "sandbox_ended",
    ].includes(code)
  )
    return new SandboxError("Conflict", message, init);
  if (status === 408 || status === 504 || code === "command_timeout")
    return new SandboxError("Timeout", message, init);
  if (status === 400 || status === 422 || code === "file_too_large")
    return new SandboxError("Validation", message, init);
  if (status === 501 || code === "not_supported")
    return new SandboxError("NotSupported", message, init);
  if (
    status === undefined &&
    !code &&
    error instanceof Error &&
    /timeout|timed out/i.test(error.message)
  )
    return new SandboxError("Timeout", message, init);
  return undefined;
}

function wrap(error: unknown): SandboxError {
  return mapMaritimeError(error) ?? SandboxError.wrap(error, "maritime");
}

export function mapMaritimeState(state: SandboxData["state"]): SandboxState {
  switch (state) {
    case "starting":
    case "resuming":
      return "creating";
    case "running":
      return "running";
    case "pausing":
      return "suspending";
    case "paused":
      return "paused";
    case "ended":
      return "destroyed";
    case "error":
      return "error";
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
function info(data: SandboxData): SandboxInfo {
  return {
    id: data.id,
    ...(data.name ? { name: data.name } : {}),
    state: mapMaritimeState(data.state),
    provider: "maritime",
    metadata: data.metadata,
    createdAt: new Date(data.createdAt),
    raw: data,
  };
}
function integer(
  value: number,
  min: number,
  max: number,
  field: string
): number {
  if (!Number.isInteger(value) || value < min || value > max)
    throw validation(`${field} must be an integer between ${min} and ${max}`);
  return value;
}
function minutes(ms: number, min: number, max: number, field: string): number {
  return integer(ms / 60_000, min, max, `${field} in whole minutes`);
}
function resources(r: ResourceSpec = {}) {
  if (r.shmMB !== undefined || r.gpu !== undefined || r.gpuCount !== undefined)
    throw validation("Maritime does not support shmMB or GPU requests");
  if (r.memoryMB !== undefined && r.memoryMB % 1024 !== 0)
    throw validation("Maritime memoryMB must be a multiple of 1024");
  return {
    ...(r.vcpus === undefined
      ? {}
      : { vcpu: integer(r.vcpus, 1, 16, "vcpus") }),
    ...(r.memoryMB === undefined
      ? {}
      : { memoryMib: integer(r.memoryMB, 1024, 65_536, "memoryMB") }),
    ...(r.diskMB === undefined
      ? {}
      : { diskGib: integer(r.diskMB / 1024, 5, 500, "diskMB / 1024") }),
  };
}
export function toMaritimeNetwork(policy: EgressPolicy): NetworkPolicy {
  if (
    policy.cidrs?.length ||
    policy.deny?.domains?.length ||
    policy.deny?.cidrs?.length ||
    policy.inject?.length
  )
    throw validation(
      "Maritime sandbox egress accepts allowlisted hostnames only; CIDRs, deny rules and injection are unsupported"
    );
  if (policy.mode !== "allow-list" && policy.domains?.length)
    throw validation("domains requires allow-list mode");
  switch (policy.mode) {
    case "allow-all":
      return { egress: "all" };
    case "block-all":
      return { egress: "none" };
    case "allow-list":
      return { egress: "allowlist", hosts: policy.domains ?? [] };
  }
}
export function toMaritimeSpec(
  spec: ResolvedSandboxSpec,
  ctx: Pick<CallContext, "idempotencyKey">
): CreateEphemeralSandboxParams {
  if (
    spec.region !== undefined ||
    spec.volumes?.length ||
    spec.secrets?.length ||
    spec.ports?.length
  )
    throw validation(
      "Maritime short-lived VMs do not accept region, volumes, secrets or declared ports; use env and ports.expose()"
    );
  if (spec.templateRef && spec.templateRef.provider !== "maritime")
    throw validation("templateRef belongs to another provider");
  if (
    spec.templateRef &&
    spec.template &&
    spec.template !== spec.templateRef.id
  )
    throw validation("template and templateRef disagree");
  if (spec.fromSnapshot && (spec.template || spec.templateRef))
    throw validation("choose either fromSnapshot or template");
  const life = spec.lifecycle ?? {};
  if (life.autoResume === false)
    throw validation(
      "Maritime always auto-resumes on data-plane and port traffic"
    );
  const onIdle = life.onIdle ?? spec.onIdle;
  if (onIdle === "stop")
    throw validation("Maritime supports onIdle pause or destroy, not stop");
  const idle = life.idleTimeoutMs;
  if (life.maxAgeMs !== undefined || spec.ttlMs !== undefined)
    throw validation(
      "Maritime cannot enforce maxAgeMs across pauses; use provider timeLimitMinutes for its running-time limit"
    );
  return {
    ...(spec.name ? { name: spec.name } : {}),
    ...((spec.fromSnapshot ?? spec.templateRef?.id ?? spec.template)
      ? { from: spec.fromSnapshot ?? spec.templateRef?.id ?? spec.template }
      : {}),
    ...(spec.env ? { env: spec.env } : {}),
    ...(spec.metadata ? { metadata: spec.metadata } : {}),
    ...resources(spec.resources),
    ...(idle === undefined
      ? {}
      : { idleMinutes: minutes(idle, 1, 60, "idleTimeoutMs") }),
    ...(onIdle ? { onIdle: onIdle === "destroy" ? "kill" : onIdle } : {}),
    ...(spec.network ? { network: toMaritimeNetwork(spec.network) } : {}),
    ...((ctx.idempotencyKey ?? spec.idempotencyKey)
      ? { idempotencyKey: ctx.idempotencyKey ?? spec.idempotencyKey }
      : {}),
  };
}

const CACHE_MARKER = /^# sbox-sdk-cache-key:([a-f0-9]{64})$/m;
function templateRef(t: SandboxTemplate): TemplateRef {
  const cacheKey =
    t.kind === "custom"
      ? CACHE_MARKER.exec(t.dockerfile ?? "")?.[1]
      : undefined;
  return {
    id: t.name,
    name: t.name,
    provider: "maritime",
    ...(cacheKey ? { cacheKey } : {}),
    createdAt: new Date(t.createdAt),
    raw: t,
  };
}
export function toMaritimeTemplate(
  spec: TemplateSpec & { cacheKey: string; name: string }
): CreateTemplateParams {
  if (spec.source.snapshot !== undefined)
    throw validation(
      "Maritime template builds accept Dockerfile or public image, not snapshots"
    );
  if (
    ("context" in spec.source && spec.source.context !== undefined) ||
    ("registryAuth" in spec.source && spec.source.registryAuth) ||
    spec.env ||
    spec.workdir !== undefined ||
    spec.user !== undefined
  )
    throw validation(
      "Maritime template builds do not accept contexts, registry auth or separate env/workdir/user; put settings in the Dockerfile"
    );
  if (!/^[a-f0-9]{64}$/.test(spec.cacheKey))
    throw validation("invalid template cache key");
  if (spec.source.image && /[\r\n]/.test(spec.source.image))
    throw validation("image must be a single registry reference");
  const source = spec.source.dockerfile ?? `FROM ${spec.source.image}\n`;
  if (CACHE_MARKER.test(source))
    throw validation("Dockerfile contains the reserved sbox cache marker");
  return {
    name: spec.name,
    dockerfile: `${source}\n# sbox-sdk-cache-key:${spec.cacheKey}\n`,
    ...resources(spec.resources),
    ...(spec.startCmd === undefined ? {} : { startCmd: spec.startCmd }),
    ...(spec.readyCmd === undefined ? {} : { readyCmd: spec.readyCmd }),
  };
}

function abortError(): SandboxError {
  return new SandboxError("Timeout", "Maritime command aborted", {
    provider: "maritime",
    aborted: true,
    retryable: false,
  });
}
function signalName(signal = "SIGKILL"): "SIGKILL" | "SIGTERM" {
  if (signal === "SIGKILL" || signal === "KILL") return "SIGKILL";
  if (signal === "SIGTERM" || signal === "TERM") return "SIGTERM";
  throw validation("Maritime supports SIGKILL or SIGTERM only");
}
// A command ended by a signal may report exitCode null; use the shell convention.
const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};
function exitCodeOf(c: {
  exitCode: number | null;
  signal: string | null;
}): number | undefined {
  if (c.exitCode !== null) return c.exitCode;
  const n = c.signal ? SIGNAL_NUMBERS[c.signal] : undefined;
  return n === undefined ? undefined : 128 + n;
}
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Native short-lived VMs. Importing this module does not load maritime-sdk. */
export const maritime = defineProvider<
  MaritimeCaps,
  MaritimeRaw,
  MaritimeOptions
>((opts = {}) => {
  assertSecureBaseUrl(opts.baseUrl ?? envValue("MARITIME_API_URL"), {
    allow: opts.allowInsecureBaseUrl,
    option: "baseUrl",
    provider: "maritime",
  });
  const client = async (ctx: CallContext): Promise<Client> => {
    const { Maritime } = await import("maritime-sdk");
    return new Maritime({ ...opts, fetch: ctx.fetch });
  };

  const handle = (
    box: NativeSandbox,
    api: Client,
    visibility?: "public" | "private"
  ): DriverHandle<MaritimeRaw> => {
    let destroying = false;
    const cleanupFailures: SandboxError[] = [];
    const pending = new Set<Promise<void>>();
    const cleanupPending = new Set<Promise<void>>();
    const observeCleanup = (task: Promise<void>): void => {
      const observed = task.catch((error) => {
        cleanupFailures.push(wrap(error));
      });
      cleanupPending.add(observed);
      void observed.then(() => cleanupPending.delete(observed));
    };
    const command = (cmd: string, exec: ExecOptions): DriverProcess => {
      if (exec.user) throw validation("Maritime run does not accept user");
      if (
        exec.timeoutMs !== undefined &&
        (!Number.isFinite(exec.timeoutMs) ||
          exec.timeoutMs <= 0 ||
          exec.timeoutMs > 3_600_000)
      )
        throw validation("command timeout must be > 0 and <= 3600000 ms");
      const events = new AsyncQueue<OutputEvent>();
      let nativeId: string | undefined;
      let cancelled = false;
      let done = false;
      let rejectPid: (error: unknown) => void = () => undefined;
      const cancelledPid = new Promise<never>((_, reject) => {
        rejectPid = reject;
      });
      // Both promises can settle before a caller reads pid.
      cancelledPid.catch(() => undefined);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const detach = () => {
        exec.signal?.removeEventListener("abort", onAbort);
        if (timeout) clearTimeout(timeout);
      };
      const cancel = (error: SandboxError) => {
        cancelled = true;
        rejectPid(error);
        events.fail(error);
        detach();
        if (nativeId && !done) observeCleanup(killNative(nativeId, "SIGKILL"));
      };
      const onAbort = () => cancel(abortError());
      const killNative = async (id: string, signal: "SIGKILL" | "SIGTERM") => {
        try {
          await box.commands.kill(id, { signal });
        } catch (error) {
          if (
            destroying &&
            (wrap(error).code === "NotFound" ||
              (error &&
                typeof error === "object" &&
                "code" in error &&
                error.code === "sandbox_ended"))
          )
            return;
          throw error;
        }
      };
      const started = (async () => {
        if (exec.signal?.aborted) throw abortError();
        exec.signal?.addEventListener("abort", onAbort, { once: true });
        const stdin =
          exec.stdin === undefined
            ? undefined
            : new TextDecoder("utf-8", { fatal: true }).decode(
                await toBytes(exec.stdin)
              );
        if (cancelled || exec.signal?.aborted) throw abortError();
        if (exec.timeoutMs !== undefined)
          timeout = setTimeout(
            () =>
              cancel(
                new SandboxError(
                  "Timeout",
                  `Maritime command timed out after ${exec.timeoutMs}ms`,
                  { provider: "maritime" }
                )
              ),
            exec.timeoutMs
          );
        const process = await box.run(cmd, {
          background: true,
          ...(exec.cwd ? { cwd: exec.cwd } : {}),
          ...(exec.env ? { env: exec.env } : {}),
          ...(stdin === undefined ? {} : { stdin }),
          ...(exec.timeoutMs === undefined
            ? {}
            : {
                timeoutSeconds: Math.max(1, Math.ceil(exec.timeoutMs / 1000)),
              }),
        });
        nativeId = process.id;
        if (cancelled) {
          try {
            await killNative(process.id, "SIGKILL");
          } catch (error) {
            cleanupFailures.push(wrap(error));
            throw error;
          }
          throw abortError();
        }
        return process.id;
      })();
      const pid = Promise.race([started, cancelledPid]);
      pid.catch(() => undefined);
      let lastOut = "";
      let lastErr = "";
      const pump = (async () => {
        try {
          const id = await started;
          for (;;) {
            if (cancelled) break;
            const c = await box.commands.get(id);
            if (cancelled) break;
            if (c.truncated)
              throw new SandboxError(
                "Provider",
                "Maritime command output exceeded the provider's retained-output limit",
                { provider: "maritime", retryable: false }
              );
            if (c.stdout.length > lastOut.length)
              events.push({
                type: "stdout",
                data: c.stdout.slice(lastOut.length),
              });
            if (c.stderr.length > lastErr.length)
              events.push({
                type: "stderr",
                data: c.stderr.slice(lastErr.length),
              });
            lastOut = c.stdout;
            lastErr = c.stderr;
            if (c.state !== "running") {
              const exitCode = exitCodeOf(c);
              if (exitCode === undefined)
                throw new SandboxError(
                  "Provider",
                  "Maritime returned a completed command without an exit code",
                  { provider: "maritime" }
                );
              events.push({
                type: "exit",
                exitCode,
                ...(c.signal ? { signal: c.signal } : {}),
              });
              break;
            }
            await delay(100);
          }
        } catch (error) {
          if (nativeId && !cancelled && !destroying) {
            try {
              await killNative(nativeId, "SIGKILL");
            } catch (cleanup) {
              cleanupFailures.push(wrap(cleanup));
            }
          }
          if (!cancelled) events.fail(wrap(error));
        } finally {
          done = true;
          detach();
          events.close();
        }
      })();
      pending.add(pump);
      void pump.then(() => pending.delete(pump));
      // pump catches failures; observe a future accidental rejection as well.
      pump.catch((error) => events.fail(wrap(error)));
      return {
        get id() {
          return nativeId ?? "pending";
        },
        pid,
        [Symbol.asyncIterator]: () => events.iterator(),
        async kill(signal) {
          const sig = signalName(signal);
          if (done) return;
          const id = await started;
          if (!done) await killNative(id, sig);
        },
      };
    };
    const snap = (s: SavedSnapshot) => ({
      id: s.name,
      name: s.name,
      provider: "maritime",
      includesMemory: true,
      createdAt: new Date(s.createdAt),
      raw: s,
    });
    return {
      id: box.id,
      ...(box.name ? { name: box.name } : {}),
      raw: box,
      getInfo: async () => info(await box.info()),
      async destroy() {
        destroying = true;
        try {
          await api.ephemeral.killEphemeral(box.id);
        } catch (error) {
          if (wrap(error).code !== "NotFound") {
            destroying = false;
            throw error;
          }
        }
        await Promise.all(pending);
        await Promise.all(cleanupPending);
        if (cleanupFailures.length)
          throw new AggregateError(
            cleanupFailures.splice(0),
            "Maritime command cleanup failed"
          );
      },
      exec: (cmd, options) => command(cmd, options),
      async spawn(cmd, options) {
        const p = command(cmd, options);
        await p.pid;
        return p;
      },
      async killProcess(id, signal) {
        await box.commands.kill(id, { signal: signalName(signal) });
      },
      async listProcesses() {
        const out: { id: string; cmd: string }[] = [];
        let cursor: string | undefined;
        do {
          const page = await box.commands.history({ cursor, limit: 100 });
          for (const c of page.data)
            if (c.state === "running")
              out.push({
                id: c.id,
                cmd: typeof c.cmd === "string" ? c.cmd : c.cmd.join(" "),
              });
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return out;
      },
      readFile: (path) => box.files.read(path),
      writeFile: (path, data) => box.files.write(path, data),
      upload: async (path, data) => box.files.write(path, await toBytes(data)),
      listDir: async (path) =>
        (await box.files.list(path)).map((e) => ({
          name: e.path.split("/").at(-1) ?? e.path,
          path: e.path,
          type: e.type,
        })),
      remove: (path, recursive) => box.files.remove(path, { recursive }),
      async watch(path, cb, recursive) {
        if (!recursive)
          throw validation(
            "Maritime file watches are recursive; pass recursive: true"
          );
        const watch = await box.files.watch(path, (e) => {
          switch (e.type) {
            case "create":
              cb({ type: "create", path: e.path });
              break;
            case "write":
              cb({ type: "modify", path: e.path });
              break;
            case "remove":
              cb({ type: "delete", path: e.path });
              break;
            case "rename":
              cb({ type: "delete", path: e.path });
              if (e.newPath) cb({ type: "create", path: e.newPath });
              break;
          }
        });
        watch.onClose((e) => {
          if (e.error) cleanupFailures.push(wrap(e.error));
        });
        return async () => {
          watch.stop();
        };
      },
      async exposePort(port, options) {
        const privatePort = options.private || visibility === "private";
        const url = await box.url(port, { token: privatePort });
        const parsed = new URL(url);
        const token = parsed.searchParams.get("token");
        if (privatePort && !token)
          throw new SandboxError(
            "Provider",
            "Maritime returned no query token for a private preview",
            { provider: "maritime" }
          );
        return {
          port,
          url,
          auth: token
            ? { type: "query", param: "token", token }
            : { type: "public" },
        };
      },
      async pause() {
        await box.pause();
      },
      async resume() {
        await box.run("true");
      },
      async setTimeout(ms) {
        await api.ephemeral.extendEphemeral(box.id, {
          timeLimitMinutes: minutes(ms, 5, 1440, "setTimeout"),
        });
      },
      async setEgressPolicy(policy) {
        await box.update({ network: toMaritimeNetwork(policy) });
      },
      async getMetrics() {
        const u = await box.usage();
        return {
          timestamp: new Date(),
          raw: u,
          ...(u.cpuPercent === null ? {} : { cpuPercent: u.cpuPercent }),
          ...(u.memoryUsedMib === null
            ? {}
            : { memoryUsedMB: u.memoryUsedMib }),
          memoryTotalMB: u.memoryMib,
          ...(u.diskUsedGib === null
            ? {}
            : { diskUsedMB: u.diskUsedGib * 1024 }),
          diskTotalMB: u.diskGib * 1024,
        };
      },
      async snapshot(options) {
        if (options.mode === "filesystem")
          throw validation(
            "Maritime save captures disk and memory together; filesystem-only mode is unavailable"
          );
        return snap(
          await box.save(
            options.name ?? `sbox-${globalThis.crypto.randomUUID()}`
          )
        );
      },
      async listSnapshots() {
        const out: ReturnType<typeof snap>[] = [];
        let cursor: string | undefined;
        do {
          const page = await api.snapshots.list({ cursor, limit: 100 });
          out.push(
            ...page.data.filter((s) => s.sourceSandboxId === box.id).map(snap)
          );
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return out;
      },
      async deleteSnapshot(id) {
        await api.snapshots.delete(id);
      },
      async createContext(options) {
        if (options.cwd || (options.language && options.language !== "python"))
          throw validation(
            "Maritime code contexts accept Python only, without cwd"
          );
        return { id: globalThis.crypto.randomUUID(), language: "python" };
      },
      async runCode(code, options) {
        if (
          (options.language && options.language !== "python") ||
          (options.context && options.context.language !== "python")
        )
          throw validation(
            "Maritime code interpreter supports Python only; use template code-interpreter"
          );
        const result = await box.runCode(code, {
          language: "python",
          ...(options.context ? { context: options.context.id } : {}),
        });
        for (const s of result.logs.stdout) options.onStdout?.(s);
        for (const s of result.logs.stderr) options.onStderr?.(s);
        const formats = {
          text: "text/plain",
          html: "text/html",
          markdown: "text/markdown",
          svg: "image/svg+xml",
          png: "image/png",
          jpeg: "image/jpeg",
          pdf: "application/pdf",
          latex: "text/latex",
          json: "application/json",
          javascript: "application/javascript",
        };
        return {
          logs: result.logs,
          ...(result.error ? { error: result.error } : {}),
          results: result.results.map((r) => {
            const mime: Record<string, string> = {};
            for (const [key, value] of Object.entries(r))
              if (typeof value === "string" && key in formats) {
                const format = Object.entries(formats).find(
                  ([k]) => k === key
                )?.[1];
                if (format) mime[format] = value;
              }
            for (const [key, value] of Object.entries(r.extra ?? {}))
              mime[key] =
                typeof value === "string" ? value : JSON.stringify(value);
            return { mime, ...(r.text === null ? {} : { text: r.text }) };
          }),
        };
      },
    };
  };
  const create = async (spec: ResolvedSandboxSpec, ctx: CallContext) => {
    const params: CreateEphemeralSandboxParams = {
      ...toMaritimeSpec(spec, ctx),
      ...(opts.timeLimitMinutes === undefined
        ? {}
        : {
            timeLimitMinutes: integer(
              opts.timeLimitMinutes,
              5,
              1440,
              "timeLimitMinutes"
            ),
          }),
    };
    if (ctx.signal?.aborted || spec.signal?.aborted) throw abortError();
    const api = await client(ctx);
    if (ctx.signal?.aborted || spec.signal?.aborted) throw abortError();
    const data = await api.ephemeral.createEphemeral(params);
    return handle(
      await api.sandboxes.connect(data),
      api,
      spec.previewVisibility
    );
  };
  async function* templates(api: Client) {
    let cursor: string | undefined;
    do {
      const page = await api.templates.list({ limit: 100, cursor });
      yield* page.data;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return {
    name: "maritime",
    capabilities: MARITIME_CAPS,
    flags: MARITIME_FLAGS,
    mapError: mapMaritimeError,
    create,
    getOrCreate: create,
    async connect(id, ctx) {
      const api = await client(ctx);
      return handle(await api.sandboxes.get(id), api);
    },
    async verify(ctx) {
      await (await client(ctx)).ephemeral.listEphemeral();
      return undefined;
    },
    async *list(filter, ctx) {
      if (filter?.limit !== undefined && filter.limit <= 0) return;
      const api = await client(ctx);
      let cursor: string | undefined;
      let count = 0;
      do {
        const page = await api.ephemeral.listEphemeral({ cursor });
        for (const data of page.sandboxes) {
          const entry = info(data);
          if (filter?.state && entry.state !== filter.state) continue;
          if (
            filter?.metadata &&
            !Object.entries(filter.metadata).every(
              ([k, v]) => entry.metadata[k] === v
            )
          )
            continue;
          yield entry;
          if (filter?.limit !== undefined && ++count >= filter.limit) return;
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
    },
    templates: {
      async build(spec, options, ctx) {
        const params = toMaritimeTemplate(spec);
        if (options.signal?.aborted) throw abortError();
        const api = await client(ctx);
        options.onEvent({ type: "status", status: "building" });
        let t = await api.templates.create({
          ...params,
          idempotencyKey: ctx.idempotencyKey,
        });
        const deadline = Date.now() + 2_400_000;
        while (t.status === "building") {
          if (options.signal?.aborted) throw abortError();
          if (Date.now() >= deadline)
            throw new SandboxError(
              "Timeout",
              "Maritime template build wait timed out; build continues remotely",
              { provider: "maritime" }
            );
          await delay(1000);
          t = await api.templates.get(t.name);
        }
        if (t.status !== "ready")
          throw new SandboxError(
            "Provider",
            t.error ?? "Maritime template build failed",
            { provider: "maritime", retryable: false }
          );
        return templateRef(t);
      },
      async lookup(key, ctx) {
        const api = await client(ctx);
        // Exact id/name takes precedence over cache-key matches on another template.
        let cached: TemplateRef | undefined;
        let named: TemplateRef | undefined;
        for await (const t of templates(api)) {
          if (t.status !== "ready") continue;
          const ref = templateRef(t);
          if (t.id === key) return ref;
          if (t.name === key) named = ref;
          if (ref.cacheKey === key) cached ??= ref;
        }
        return named ?? cached;
      },
      async *list(ctx) {
        for await (const t of templates(await client(ctx)))
          if (t.status === "ready") yield templateRef(t);
      },
      async delete(id, ctx) {
        const api = await client(ctx);
        for await (const t of templates(api))
          if (t.id === id || t.name === id) {
            await api.templates.delete(t.name);
            return;
          }
        throw new SandboxError("NotFound", `No Maritime template ${id}`, {
          provider: "maritime",
        });
      },
    },
  };
});

async function toBytes(
  data: import("../adapter/index.js").FileBody
): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  const reader = data.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      parts.push(result.value);
      size += result.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
