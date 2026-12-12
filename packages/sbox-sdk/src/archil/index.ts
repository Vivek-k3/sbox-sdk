/** Persistent Archil Firecracker sandboxes. Requires disk >=1.15.1 and Node >=22.19. */
import type {
  Archil,
  ArchilOptions,
  CreateSandboxRequest,
  Disk,
  Image,
  Sandbox,
  SandboxNetwork,
  SandboxProcess,
  SandboxProcessResult,
  SandboxStatus,
} from "disk";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  baseCapabilities,
  defineProvider,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityFlags,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverProcess,
  DriverPty,
  EgressPolicy,
  ExecOptions,
  FileBody,
  OutputEvent,
  Preview,
  PtyOptions,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxState,
  TemplateRef,
  VolumeInfo,
} from "../adapter/index.js";

type Mod = typeof import("disk");
export type ArchilRaw = Sandbox;
export interface ArchilProviderOptions extends ArchilOptions {
  /** Default public OCI reference. Defaults to node:24-bookworm. */
  image?: string;
  /** Default prepared Archil image ID, mutually exclusive with image. */
  imageId?: string;
  /** Lifetime of newly issued private port tokens. Defaults to 1h. */
  portTokenTtl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
}
export const ARCHIL_CAPS = {
  ...baseCapabilities(),
  list: "native",
  stop: "native",
  pause: "native",
  setTimeout: "native",
  background: "native",
  streaming: "native",
  killProcess: "native",
  pty: "native",
  stdin: "native",
  filesUpload: "native",
  exposePort: "native",
  privatePreview: "native",
  egressControl: "native",
  fork: "native",
  volumes: "native",
  region: "native",
  templateBuild: "emulated",
  filesWatch: "unsupported",
  codeInterpreter: "unsupported",
  statefulKernel: "unsupported",
  ssh: "unsupported",
  proxiedFetch: "unsupported",
  snapshot: "unsupported",
  gpu: "unsupported",
  secretsVault: "unsupported",
  metrics: "unsupported",
} as const satisfies CapabilityMap;
export type ArchilCaps = typeof ARCHIL_CAPS;
export const ARCHIL_FLAGS = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: true,
  preservesMemoryOnPause: true,
  previewModel: "subdomain",
  previewBrowserAuth: false,
  templateSources: ["image"],
  // Sandbox names are unique per account. `create()` always names the sandbox
  // (the key's hash when unnamed) and stamps a retry label, so a retry finds
  // the first attempt by name, and a racing retry gets a 409 and adopts the
  // winner instead of making a twin.
  idempotency: "exact",
  limits: {
    // Archil allows 32 labels; the retry and private-preview labels take two.
    maxLabels: 30,
    maxLabelKeyLength: 63,
    // Archil's cap is 256 bytes; the adapter enforces the byte length itself.
    maxLabelValueLength: 256,
    // Idle and session TTLs are whole seconds, rounded up.
    idleTimeoutStepMs: 1000,
    maxAgeStepMs: 1000,
  },
  specSupport: {
    // Disks grow with their contents and have no size or GPU knobs.
    diskMB: "rejected",
    gpu: "rejected",
    shmMB: "rejected",
    // Whole seconds, rounded up. The idle clock counts process connections.
    idleTimeoutMs: "approximate",
    // Rounded up to seconds, 60s to 24h, and the budget restarts every session.
    maxAgeMs: "approximate",
  },
  // Archil sizes are free-form, not tiers. The presets omit `diskMB` because
  // the default ladder's disk sizes would make every preset reject.
  sizes: {
    large: { memoryMB: 8192, vcpus: 4 },
    medium: { memoryMB: 4096, vcpus: 2 },
    small: { memoryMB: 2048, vcpus: 1 },
    xlarge: { memoryMB: 16_384, vcpus: 8 },
  },
} as const satisfies CapabilityFlags;

const validation = (message: string) =>
  new SandboxError("Validation", message, {
    provider: "archil",
    retryable: false,
  });
function unsupported(message: string): never {
  throw new SandboxError("NotSupported", message, {
    provider: "archil",
    retryable: false,
  });
}
export function mapArchilError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!(error instanceof Error)) return undefined;
  // File-transfer errors can wrap an API error with the useful status/code.
  if (error.cause instanceof Error) {
    const nested = mapArchilError(error.cause);
    if (nested) return nested;
  }
  // A user abort is final: never retry it, whatever its message says.
  if (error.name === "AbortError")
    return new SandboxError("Timeout", error.message, {
      aborted: true,
      cause: error,
      provider: "archil",
      retryable: false,
    });
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : undefined;
  const detail =
    "code" in error && typeof error.code === "string" ? error.code : "";
  const message = `${detail} ${error.message}`;
  const code =
    status === 401 || status === 403
      ? "Unauthorized"
      : status === 404 ||
          /ENOENT|NoSuchKey|no such file or directory/i.test(message)
        ? "NotFound"
        : status === 409
          ? "Conflict"
          : status === 429 ||
              /quota|concurrency.limit|resource.exhausted/i.test(message)
            ? "QuotaExceeded"
            : status === 408 || status === 504
              ? "Timeout"
              : // A rejected request must not be retried because its text says "timeout".
                status === 400 || status === 422
                ? "Validation"
                : /timeout|timed.out/i.test(message)
                  ? "Timeout"
                  : undefined;
  return code
    ? new SandboxError(code, error.message, {
        cause: error,
        provider: "archil",
        status,
      })
    : undefined;
}
export function mapArchilStatus(status: SandboxStatus): SandboxState {
  switch (status) {
    case "pending":
      return "creating";
    case "running":
      return "running";
    case "pausing":
    case "stopping":
      return "suspending";
    case "paused":
      return "paused";
    case "stopped":
    case "exited":
      return "stopped";
    case "failed":
      return "error";
    case "deleting":
      return "suspending";
    case "deleted":
      return "destroyed";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}
const PRIVATE_LABEL = "_sbox_archil_private";
const RETRY_LABEL = "_sbox_archil_retry";
function info(s: Sandbox): SandboxInfo {
  const metadata = Object.fromEntries(
    Object.entries(s.labels).filter(
      ([k]) => k !== PRIVATE_LABEL && k !== RETRY_LABEL
    )
  );
  return {
    id: s.id,
    name: s.name,
    provider: "archil",
    state: mapArchilStatus(s.status),
    metadata,
    createdAt: s.createdAt,
    raw: s,
  };
}
function seconds(ms: number, min: number, max: number, field: string): number {
  if (!Number.isFinite(ms) || ms < min * 1000 || ms > max * 1000)
    throw validation(
      `${field} must be between ${min * 1000} and ${max * 1000} milliseconds`
    );
  return Math.ceil(ms / 1000);
}
export function toArchilNetwork(policy: EgressPolicy): SandboxNetwork {
  if (
    policy.mode !== "allow-list" &&
    (policy.domains?.length || policy.cidrs?.length)
  )
    throw validation("domains/cidrs require allow-list mode");
  if (
    policy.mode !== "allow-all" &&
    (policy.deny?.domains?.length || policy.deny?.cidrs?.length)
  )
    throw validation("deny rules require allow-all mode");
  const allow: NonNullable<NonNullable<SandboxNetwork["egress"]>["allow"]> = [];
  const transforms = new Map<string, Record<string, string>>();
  // Transform rules must precede plain allow rules: Archil uses the first match.
  for (const injection of policy.inject ?? []) {
    if (policy.mode === "block-all")
      throw validation(
        "credential injection cannot grant access in block-all mode"
      );
    if (
      policy.mode === "allow-list" &&
      injection.domains.some(
        (d) =>
          !policy.domains?.some(
            (allowed) => allowed.toLowerCase() === d.toLowerCase()
          )
      )
    )
      throw validation(
        "injection domains must be explicitly included in the allow-list"
      );
    const headers: Record<string, string> = {};
    for (const [name, secret] of Object.entries(injection.headers)) {
      if (typeof secret === "string") headers[name] = secret;
      else if (secret.value === undefined)
        unsupported(
          "Archil credential brokering requires inline secret values; named vault references are unsupported"
        );
      else headers[name] = secret.value;
    }
    for (const domain of injection.domains) {
      const target = domain.toLowerCase();
      for (const previous of transforms.keys()) {
        if (
          previous !== target &&
          (previous.includes("*") || target.includes("*"))
        )
          unsupported(
            "Multiple credential-injection targets with wildcards cannot be combined safely with Archil's first-match rules; use a single selector or exact domains"
          );
      }
      const combined = transforms.get(target) ?? {};
      for (const [header, value] of Object.entries(headers)) {
        const prior = Object.keys(combined).find(
          (key) => key.toLowerCase() === header.toLowerCase()
        );
        if (prior && combined[prior] !== value)
          throw validation(
            `conflicting injection header ${header} for ${target}`
          );
        combined[prior ?? header] = value;
      }
      transforms.set(target, combined);
    }
  }
  for (const [target, headers] of transforms)
    allow.push({ target, transform: { headers } });
  allow.push(...(policy.domains ?? []), ...(policy.cidrs ?? []));
  return {
    egress: {
      default: policy.mode === "allow-all" ? "allow" : "deny",
      allow,
      deny: [...(policy.deny?.domains ?? []), ...(policy.deny?.cidrs ?? [])],
    },
  };
}
export function toArchilRequest(
  spec: ResolvedSandboxSpec,
  options: ArchilProviderOptions = {}
): CreateSandboxRequest {
  if (spec.fromSnapshot)
    unsupported(
      "Archil checkpoints are not standalone snapshots; use fork() on the source sandbox"
    );
  if (spec.templateRef && spec.templateRef.provider !== "archil")
    throw validation("templateRef belongs to another provider");
  if (options.image && options.imageId)
    throw validation("image and imageId are mutually exclusive");
  const resources = spec.resources;
  if (
    resources?.diskMB !== undefined ||
    resources?.shmMB !== undefined ||
    resources?.gpu !== undefined ||
    resources?.gpuCount !== undefined
  )
    unsupported("Archil does not expose diskMB, shmMB, or GPU allocation");
  if (
    resources?.vcpus !== undefined &&
    (!Number.isInteger(resources.vcpus) ||
      resources.vcpus < 1 ||
      resources.vcpus > 32)
  )
    throw validation("vcpus must be an integer between 1 and 32");
  if (
    resources?.memoryMB !== undefined &&
    (!Number.isInteger(resources.memoryMB) ||
      resources.memoryMB < 256 ||
      resources.memoryMB > 65_536)
  )
    throw validation("memoryMB must be an integer between 256 and 65536");
  const lifecycle = spec.lifecycle;
  if (lifecycle?.onIdle === "stop")
    unsupported("Archil supports onIdle pause or destroy, not stop");
  if (lifecycle?.autoResume === false)
    unsupported(
      "Archil automatically wakes on authenticated ingress; autoResume cannot be disabled"
    );
  const env = { ...spec.env };
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress")
      unsupported(
        "Use network.inject with inline values for Archil egress secrets"
      );
    if (secret.value === undefined)
      unsupported(
        "Archil has no named environment secret vault; supply an inline value"
      );
    const key = secret.envVar ?? secret.name;
    if (env[key] !== undefined && env[key] !== secret.value)
      throw validation(`conflicting environment secret ${key}`);
    env[key] = secret.value;
  }
  if (
    spec.name !== undefined &&
    !/^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/.test(spec.name)
  )
    throw validation(
      "Archil names must be 1-63 lowercase letters, digits, or dashes"
    );
  if (
    Object.keys(spec.metadata ?? {}).some(
      (k) => k === PRIVATE_LABEL || k === RETRY_LABEL
    )
  )
    throw validation("metadata uses a reserved Archil adapter label");
  const labels = {
    ...spec.metadata,
    ...(spec.previewVisibility === "private"
      ? { [PRIVATE_LABEL]: "true" }
      : {}),
  };
  if (
    Object.keys(labels).length > 32 ||
    Object.entries(labels).some(
      ([k, v]) =>
        !/^[\w./:-]{1,63}$/.test(k) || new TextEncoder().encode(v).length > 256
    )
  )
    throw validation(
      "Archil labels require at most 32 keys of 1-63 valid characters and values up to 256 bytes"
    );
  for (const port of spec.ports ?? [])
    if (!Number.isInteger(port) || port < 1 || port > 65_535)
      throw validation("ports must be integers between 1 and 65535");
  for (const mount of spec.volumes ?? [])
    if (!mount.mountPath.startsWith("/") || /\s/.test(mount.mountPath))
      throw validation(
        "volume mount paths must be absolute and contain no whitespace"
      );
  const template = spec.templateRef?.id ?? spec.template;
  const prepared =
    template && /^[a-f\d]{64}$/.test(template) ? template : undefined;
  return {
    name: spec.name,
    labels,
    env,
    vcpuCount: resources?.vcpus,
    memSizeMiB: resources?.memoryMB,
    ...(template
      ? prepared
        ? { imageId: prepared }
        : { baseImage: template }
      : options.imageId
        ? { imageId: options.imageId }
        : { baseImage: options.image ?? "node:24-bookworm" }),
    ...(lifecycle?.idleTimeoutMs === undefined
      ? {}
      : {
          idleTtlSeconds: seconds(
            lifecycle.idleTimeoutMs,
            0,
            86_400,
            "idleTimeoutMs"
          ),
        }),
    ...(lifecycle?.maxAgeMs === undefined
      ? {}
      : { maxTtlSeconds: seconds(lifecycle.maxAgeMs, 60, 86_400, "maxAgeMs") }),
    onTimeout: lifecycle?.onIdle === "destroy" ? "delete" : "pause",
    network: spec.network ? toArchilNetwork(spec.network) : undefined,
    ports: spec.previewVisibility === "private" ? undefined : spec.ports,
    mounts: spec.volumes?.map((m) => ({
      disk: m.id,
      path: m.mountPath,
      readOnly: m.readOnly,
    })),
  };
}
function exitCode(result: SandboxProcessResult): number {
  if (result.status === "timed_out")
    throw new SandboxError(
      "Timeout",
      result.exitReason ?? "Archil process timed out",
      { provider: "archil" }
    );
  if (result.exitCode !== undefined) return result.exitCode;
  throw new SandboxError(
    "Provider",
    `Archil process finished without an exit code (${result.status})`,
    { provider: "archil" }
  );
}
function processDriver(
  start: Promise<SandboxProcess>,
  id: string,
  signal?: AbortSignal,
  onSettled?: (process: SandboxProcess) => void
): DriverProcess {
  const output = new AsyncQueue<OutputEvent>();
  let native: SandboxProcess | undefined;
  let cancellation: Promise<void> | undefined;
  let abortError: SandboxError | undefined;
  let interrupt!: (error: SandboxError) => void;
  const interrupted = new Promise<SandboxError>((resolve) => {
    interrupt = resolve;
  });
  const cleanup = () => signal?.removeEventListener("abort", abort);
  const cancel = (process: SandboxProcess) => {
    cancellation ??= (async () => {
      try {
        await process.kill();
      } finally {
        await process.disconnect();
      }
    })();
    // Cancellation is already delivered through output. Observe cleanup errors too.
    void cancellation.catch(() => {});
    return cancellation;
  };
  const abort = () => {
    abortError = new SandboxError("Timeout", "Archil command aborted", {
      provider: "archil",
      aborted: true,
      retryable: false,
      cause: signal?.reason,
    });
    interrupt(abortError);
    output.fail(abortError);
    cleanup();
    if (native) void cancel(native);
  };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const pump = async () => {
    try {
      const process = await start;
      native = process;
      if (abortError) {
        await cancel(process);
        return;
      }
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      for await (const chunk of process.output) {
        const text = decoders[chunk.stream].decode(chunk.data, {
          stream: true,
        });
        if (text) output.push({ type: chunk.stream, data: text });
      }
      for (const stream of ["stdout", "stderr"] as const) {
        const text = decoders[stream].decode();
        if (text) output.push({ type: stream, data: text });
      }
      output.push({ type: "exit", exitCode: exitCode(await process.wait()) });
      output.close();
    } catch (error) {
      if (!abortError) output.fail(mapArchilError(error) ?? error);
    } finally {
      cleanup();
      if (native) onSettled?.(native);
    }
  };
  void pump();
  return {
    id,
    get pid() {
      const cancelled = interrupted.then((error) => {
        throw error;
      });
      return abortError
        ? cancelled
        : Promise.race([start.then((p) => p.id), cancelled]);
    },
    [Symbol.asyncIterator]: () => output.iterator(),
    async kill(signal) {
      if (signal)
        unsupported(
          "Archil process kill does not accept a signal; omit the signal argument"
        );
      await (await start).kill();
    },
    async writeStdin(data) {
      await (await start).sendInput(data);
    },
    async closeStdin() {
      await (await start).closeStdin();
    },
  };
}
function runOptions(options: ExecOptions) {
  if (options.user)
    unsupported(
      "Archil processes run as the image's default user; per-command user is unsupported"
    );
  return {
    cwd: options.cwd,
    env: options.env,
    collectOutput: false,
    ...(options.timeoutMs === undefined
      ? {}
      : {
          timeoutSeconds: seconds(
            options.timeoutMs,
            0.001,
            86_400,
            "timeoutMs"
          ),
        }),
  };
}
function pty(process: SandboxProcess): DriverPty {
  const output = new AsyncQueue<Uint8Array>();
  const done = (async () => {
    try {
      for await (const chunk of process.output) output.push(chunk.data);
      const code = exitCode(await process.wait());
      output.close();
      return code;
    } catch (error) {
      output.fail(error);
      throw error;
    }
  })();
  void done.catch(() => {});
  return {
    id: process.id,
    output: { [Symbol.asyncIterator]: () => output.iterator() },
    write: (data) => process.sendInput(data),
    resize: (cols, rows) => process.resize({ cols, rows }),
    kill: () => process.kill(),
    wait: () => done,
  };
}
function volume(disk: Disk): VolumeInfo {
  return {
    id: disk.id,
    name: disk.name,
    region: disk.region,
    createdAt: new Date(disk.createdAt),
    raw: disk,
  };
}
function template(image: Image, extra: Partial<TemplateRef> = {}): TemplateRef {
  return {
    id: image.imageId,
    provider: "archil",
    createdAt: image.createdAt,
    raw: image,
    ...extra,
  };
}
async function retryName(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key)
  );
  return `sbox-${Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  )
    .join("")
    .slice(0, 58)}`;
}

const makeArchil = defineProvider<
  ArchilCaps,
  ArchilRaw,
  ArchilProviderOptions | undefined
>((options = {}) => {
  assertSecureBaseUrl(options.baseUrl, {
    allow: options.allowInsecureBaseUrl,
    option: "baseUrl",
    provider: "archil",
  });
  assertSecureBaseUrl(options.s3BaseUrl, {
    allow: options.allowInsecureBaseUrl,
    option: "s3BaseUrl",
    provider: "archil",
  });
  let mod: Promise<Mod> | undefined;
  const clients = new Map<string, Promise<Archil>>();
  function client(region = options.region): Promise<Archil> {
    const key = region ?? "";
    let cached = clients.get(key);
    if (!cached) {
      mod ??= import("disk");
      cached = mod.then((m) => new m.Archil({ ...options, region }));
      clients.set(key, cached);
    }
    return cached;
  }
  const templateIds = new Map<string, TemplateRef>();
  const templateCache = new Map<string, TemplateRef>();
  const templateAliases = new Map<string, TemplateRef>();
  function handle(sandbox: Sandbox): DriverHandle<ArchilRaw> {
    const tokens = new Map<number, { id: string; preview: Preview }>();
    const processes = new Map<string, SandboxProcess>();
    const portMutations = new Map<number, Promise<unknown>>();
    function mutatePort<T>(
      port: number,
      operation: () => Promise<T>
    ): Promise<T> {
      const prior = portMutations.get(port) ?? Promise.resolve();
      const next = prior.catch(() => {}).then(operation);
      portMutations.set(port, next);
      const cleanup = () => {
        if (portMutations.get(port) === next) portMutations.delete(port);
      };
      void next.then(cleanup, cleanup);
      return next;
    }
    function evict(process: SandboxProcess) {
      if (processes.get(process.id) === process) processes.delete(process.id);
    }
    const ownedForks = new Set<DriverHandle<ArchilRaw>>();
    function command(cmd: string, opts: ExecOptions): DriverProcess {
      const mapped = runOptions(opts);
      opts.signal?.throwIfAborted();
      const start = sandbox.run(cmd, mapped).then((p) => {
        processes.set(p.id, p);
        return p;
      });
      return processDriver(start, "pending", opts.signal, evict);
    }
    const driver: DriverHandle<ArchilRaw> = {
      id: sandbox.id,
      name: sandbox.name,
      raw: sandbox,
      async getInfo() {
        return info(await sandbox.refresh());
      },
      async destroy() {
        try {
          await sandbox.refresh();
          if (sandbox.status === "deleted") return;
          for (const child of ownedForks)
            await child.destroy({ attempt: 1, fetch: globalThis.fetch });
          ownedForks.clear();
          if (!["stopped", "exited", "failed"].includes(sandbox.status))
            await sandbox.stop();
          // A Conflict for child forks is retained: never recursively delete unrelated sandboxes.
          await sandbox.delete();
        } catch (error) {
          if (mapArchilError(error)?.code !== "NotFound") throw error;
        }
      },
      exec(cmd, opts): DriverExec {
        return command(cmd, opts);
      },
      async spawn(cmd, opts) {
        const process = command(cmd, opts);
        return Object.assign(process, { id: await process.pid });
      },
      async connectProcess(id) {
        const p = await sandbox.attach(id, { collectOutput: false });
        processes.set(id, p);
        return processDriver(Promise.resolve(p), id, undefined, evict);
      },
      async killProcess(id, signal) {
        if (signal)
          unsupported(
            "Archil process kill does not accept a signal; omit the signal argument"
          );
        if (processes.has(id)) await processes.get(id)!.kill();
        else {
          const p = await sandbox.attach(id, { collectOutput: false });
          try {
            await p.kill();
          } finally {
            await p.disconnect();
          }
        }
      },
      async readFile(path) {
        const chunks: Uint8Array[] = [];
        let length = 0;
        await sandbox.files.downloadFile(path, (chunk) => {
          chunks.push(new Uint8Array(chunk));
          length += chunk.length;
        });
        const result = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          result.set(chunk, offset);
          offset += chunk.length;
        }
        return result;
      },
      writeFile: (path, bytes) => sandbox.files.uploadFile(bytes, path),
      async upload(path, body: FileBody) {
        await sandbox.files.uploadFile(
          typeof body === "string" ? new TextEncoder().encode(body) : body,
          path
        );
      },
      async stop() {
        await sandbox.stop();
      },
      async pause() {
        await sandbox.pause();
      },
      async resume() {
        await sandbox.refresh();
        if (sandbox.status === "paused") await sandbox.resume();
        else if (sandbox.status !== "running") await sandbox.start();
      },
      async setTimeout(ms) {
        await sandbox.setTimeout({
          timeoutSeconds: seconds(ms, 60, 86_400, "timeout"),
        });
      },
      exposePort(port, opts) {
        return mutatePort(port, async () => {
          if (!opts.private && sandbox.labels[PRIVATE_LABEL] !== "true")
            return {
              port,
              url: `https://${await sandbox.exposePort(port)}`,
              auth: { type: "public" },
            };
          await sandbox.unexposePort(port);
          // Services can publish ports separately. Do not promise privacy while one does.
          await sandbox.refresh();
          if (sandbox.endpoints?.some((e) => e.port === port))
            throw new SandboxError(
              "Conflict",
              "Disable the service publishing this port before requesting a private preview",
              { provider: "archil" }
            );
          const prior = tokens.get(port);
          if (prior) await sandbox.deletePortToken(prior.id);
          const access = await sandbox.createPortToken(port, {
            ttl: options.portTokenTtl ?? "1h",
          });
          const preview: Preview = {
            port,
            url: `https://${access.hostname}`,
            expiresAt: access.expiresAt,
            auth: {
              type: "header",
              headers: { "X-Archil-Token": access.token },
            },
          };
          tokens.set(port, { id: access.id, preview });
          return preview;
        });
      },
      unexposePort(port) {
        return mutatePort(port, async () => {
          await sandbox.unexposePort(port);
          // Revoke all port tokens, including tokens created by earlier connections.
          for (const token of await sandbox.listPortTokens())
            if (token.port === port) await sandbox.deletePortToken(token.id);
          tokens.delete(port);
          await sandbox.refresh();
          if (sandbox.endpoints?.some((e) => e.port === port))
            throw new SandboxError(
              "Conflict",
              "This port is still published by a service; disable that service to remove public access",
              { provider: "archil" }
            );
        });
      },
      async listPorts() {
        await sandbox.refresh();
        const endpoints = new Map(
          (await sandbox.listPorts()).map((p) => [p.port, p])
        );
        for (const endpoint of sandbox.endpoints ?? [])
          endpoints.set(endpoint.port, endpoint);
        const publicPorts: Preview[] = [...endpoints.values()].map((p) => ({
          port: p.port,
          url: `https://${p.hostname}`,
          auth: { type: "public" },
        }));
        for (const { id, preview } of tokens.values()) {
          try {
            await sandbox.getPortToken(id);
            if (!publicPorts.some((p) => p.port === preview.port))
              publicPorts.push(preview);
          } catch (error) {
            if (mapArchilError(error)?.code !== "NotFound") throw error;
          }
        }
        return publicPorts;
      },
      async setEgressPolicy(policy) {
        await sandbox.updateNetwork(toArchilNetwork(policy));
      },
      async createPty(opts: PtyOptions) {
        return pty(
          await sandbox.run(opts.cmd ?? "/bin/sh", {
            ...runOptions(opts),
            terminal: { cols: opts.cols ?? 80, rows: opts.rows ?? 24 },
          })
        );
      },
      async connectPty(id) {
        return pty(await sandbox.attach(id, { collectOutput: false }));
      },
      async fork(count) {
        const children: DriverHandle<ArchilRaw>[] = [];
        try {
          for (let i = 0; i < count; i++) {
            const child = handle(await sandbox.fork());
            children.push(child);
            ownedForks.add(child);
          }
          return children;
        } catch (error) {
          await Promise.allSettled(
            children
              .toReversed()
              .map((child) =>
                child.destroy({ attempt: 1, fetch: globalThis.fetch })
              )
          );
          throw error;
        }
      },
    };
    return driver;
  }
  async function createSandbox(
    spec: ResolvedSandboxSpec,
    ctx: CallContext,
    byName = false
  ): Promise<DriverHandle<ArchilRaw>> {
    const request = toArchilRequest(spec, options);
    ctx.signal?.throwIfAborted();
    const c = await client(spec.region);
    const key = ctx.idempotencyKey ?? spec.idempotencyKey;
    if (key) {
      const retry = await retryName(key);
      request.name ??= retry;
      request.labels = { ...request.labels, [RETRY_LABEL]: retry };
      if (Object.keys(request.labels).length > 32)
        throw validation(
          "Archil allows 32 labels including adapter retry/privacy labels"
        );
    }
    const reusable = (s: Sandbox) =>
      s.name === request.name &&
      (byName || s.labels[RETRY_LABEL] === request.labels?.[RETRY_LABEL]) &&
      s.status !== "deleting" &&
      s.status !== "deleted" &&
      (!byName || s.status !== "failed");
    async function reuse(s: Sandbox) {
      const driver = handle(s);
      if (byName && ["paused", "stopped", "exited"].includes(s.status))
        await driver.resume!(ctx);
      return driver;
    }
    if (key || byName) {
      const existing = (await c.sandboxes.list({ name: request.name })).find(
        reusable
      );
      if (existing) return reuse(existing);
    }
    try {
      return handle(await c.sandboxes.create(request));
    } catch (error) {
      if ((key || byName) && mapArchilError(error)?.code === "Conflict") {
        const winner = (await c.sandboxes.list({ name: request.name })).find(
          reusable
        );
        if (winner) return reuse(winner);
      }
      throw error;
    }
  }
  return {
    name: "archil",
    capabilities: ARCHIL_CAPS,
    flags: ARCHIL_FLAGS,
    mapError: mapArchilError,
    create: (spec, ctx) => createSandbox(spec, ctx),
    getOrCreate: (spec, ctx) => createSandbox(spec, ctx, true),
    async connect(id) {
      return handle(await (await client()).sandboxes.get(id));
    },
    async *list(filter) {
      if (filter?.limit !== undefined && filter.limit <= 0) return;
      const all = await (
        await client()
      ).sandboxes.list({
        labels: filter?.metadata ? { ...filter.metadata } : undefined,
      });
      let count = 0;
      for (const s of all) {
        const item = info(s);
        if (
          item.state === "destroyed" ||
          (filter?.state && item.state !== filter.state) ||
          !Object.entries(filter?.metadata ?? {}).every(
            ([k, v]) => item.metadata[k] === v
          )
        )
          continue;
        yield item;
        count++;
        if (filter?.limit !== undefined && count >= filter.limit) return;
      }
    },
    async verify() {
      await (await client()).disks.listPage({ limit: 1 });
      return undefined;
    },
    templates: {
      async build(spec, opts) {
        if (!spec.source.image)
          unsupported(
            "Archil only prepares OCI image sources; Dockerfile and snapshot builds are unsupported"
          );
        if (
          (spec.env && Object.keys(spec.env).length) ||
          spec.workdir ||
          spec.user ||
          spec.startCmd ||
          spec.readyCmd
        )
          unsupported(
            "Archil image builds cannot customize env, workdir, user, startCmd or readyCmd"
          );
        toArchilRequest({ resources: spec.resources }, options);
        opts.signal?.throwIfAborted();
        opts.onEvent({ type: "status", status: "building" });
        const image = await (
          await client()
        ).images.build({
          source: spec.source.image,
          registryAuth: spec.source.registryAuth,
          vcpuCount: spec.resources?.vcpus,
          memSizeMiB: spec.resources?.memoryMB,
        });
        const ref = template(image, {
          name: spec.name,
          cacheKey: spec.cacheKey,
        });
        templateCache.set(spec.cacheKey, ref);
        templateAliases.set(spec.name, ref);
        templateIds.set(ref.id, ref);
        return ref;
      },
      async lookup(id) {
        // Native image IDs always win, including IDs built by another instance.
        if (!/^[a-f\d]{64}$/.test(id))
          return templateCache.get(id) ?? templateAliases.get(id);
        const cached = templateIds.get(id);
        if (cached) return cached;
        try {
          const image = await (await client()).images.get(id);
          return image.status === "ready" ? template(image) : undefined;
        } catch (error) {
          if (mapArchilError(error)?.code !== "NotFound") throw error;
          return templateCache.get(id) ?? templateAliases.get(id);
        }
      },
    },
    volumes: {
      async create(spec) {
        if (spec.sizeMB !== undefined)
          unsupported(
            "Archil disks grow with their contents; fixed sizeMB allocation is unsupported"
          );
        const result = await (
          await client(spec.region)
        ).disks.create({ name: spec.name, authMethods: [] });
        return volume(result.disk);
      },
      async get(id) {
        const c = await client();
        if (!id.startsWith("dsk-")) {
          const disk = (await c.disks.list({ name: id })).find(
            (d) => d.name === id
          );
          return disk ? volume(disk) : undefined;
        }
        try {
          return volume(await c.disks.get(id));
        } catch (error) {
          if (mapArchilError(error)?.code === "NotFound") return undefined;
          throw error;
        }
      },
      async *list() {
        for (const disk of await (await client()).disks.list())
          yield volume(disk);
      },
      async delete(id) {
        await (await (await client()).disks.get(id)).delete();
      },
    },
  };
});

/** Create a lazy, independently configured Archil provider. */
export function archil(options: ArchilProviderOptions = {}) {
  return makeArchil(options);
}
