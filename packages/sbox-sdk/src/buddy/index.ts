/** Buddy.Works persistent VMs. The optional SDK requires Node ^20.19.0 or >=22.12.0. */
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";

import type {
  ConnectionConfig,
  CreateSandboxConfig,
  Sandbox as BuddySandbox,
  Command,
  ShortSnapshotView,
} from "@buddy-works/sandbox-sdk";

import {
  assertEnvKeys,
  assertSecureBaseUrl,
  AsyncQueue,
  SandboxError,
  shellQuote,
} from "../adapter/index.js";
import type {
  CapabilityFlags,
  CapabilityMap,
  SandboxProvider,
  DriverHandle,
  DriverProcess,
  OutputEvent,
  ExecOptions,
  ResolvedSandboxSpec,
  SandboxState,
  SandboxInfo,
  SnapshotRef,
  Preview,
  TemplateRef,
  CallContext,
} from "../adapter/index.js";
import { bytes, commandRequest, userCommand } from "./command.js";

type Mod = typeof import("@buddy-works/sandbox-sdk");
let mod: Promise<Mod> | undefined;
const load = () => (mod ??= import("@buddy-works/sandbox-sdk"));
const PROVIDER = "buddy";
type Data = BuddySandbox["data"];
type Endpoint = NonNullable<Data["endpoints"]>[number];
type WritableEndpoint = NonNullable<CreateSandboxConfig["endpoints"]>[number];

export interface BuddyOptions extends ConnectionConfig {
  /** Default OS, never a Docker image. */
  os?: "ubuntu:22.04" | "ubuntu:24.04";
  /** Stable credentials for adapter-managed private HTTP endpoints. */
  previewAuth?: { username: string; password: string };
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
}
export const BUDDY_CAPS = {
  background: "native",
  codeInterpreter: "emulated",
  egressControl: "unsupported",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "native",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "unsupported",
  pause: "unsupported",
  privatePreview: "native",
  proxiedFetch: "unsupported",
  pty: "unsupported",
  region: "native",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "unsupported",
  stop: "native",
  streaming: "emulated",
  templateBuild: "emulated",
  volumes: "unsupported",
} as const satisfies CapabilityMap;
export type BuddyCaps = typeof BUDDY_CAPS;

/** Buddy's fixed local disk; `toBuddyConfig` accepts only this `diskMB`. */
const DISK_MB = 51_200;

const BUDDY_FLAGS: CapabilityFlags = {
  exitCodeNative: true,
  perCommandEnvCwd: true,
  preservesDiskOnStop: true,
  preservesMemoryOnPause: false,
  previewModel: "tunnel",
  previewBrowserAuth: false,
  resumeChangesId: false,
  templateSources: ["snapshot"],
  // `create()` derives a unique Buddy identifier from the key (or uses
  // `spec.name`) and looks it up first; a racing create gets a 409 and
  // reconnects to the winner instead of making a twin.
  idempotency: "exact",
  limits: {
    // `timeout` is sent as whole seconds, rounded up (`seconds()`).
    idleTimeoutStepMs: 1000,
  },
  // Buddy sells paired vCPU x 2 GiB tiers (1x2 ... 12x24) on a fixed 50 GiB
  // disk. The presets land on four of them.
  sizes: {
    large: { diskMB: DISK_MB, memoryMB: 8192, vcpus: 4 },
    medium: { diskMB: DISK_MB, memoryMB: 4096, vcpus: 2 },
    small: { diskMB: DISK_MB, memoryMB: 2048, vcpus: 1 },
    xlarge: { diskMB: DISK_MB, memoryMB: 16_384, vcpus: 8 },
  },
  specSupport: {
    // Only the fixed 50 GiB is accepted; any other value throws.
    diskMB: "rejected",
    gpu: "rejected",
    // Whole seconds, rounded up.
    idleTimeoutMs: "approximate",
    // Hard age limits (maxAgeMs / ttlMs) throw.
    maxAgeMs: "rejected",
    // CPU and memory snap up to the smallest paired tier.
    memoryMB: "approximate",
    shmMB: "rejected",
    vcpus: "approximate",
  },
};
export type BuddyRaw = BuddySandbox;

const validation = (message: string) =>
  new SandboxError("Validation", message, { provider: PROVIDER });
const failure = (message: string) =>
  new SandboxError("Provider", message, { provider: PROVIDER });

export function mapBuddyError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!(error instanceof Error)) return undefined;
  const status =
    "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : undefined;
  const code = "code" in error ? error.code : undefined;
  const opts = { cause: error, provider: PROVIDER, status };
  const msg = error.message;
  if (status === 401 || status === 403)
    return new SandboxError(
      "Unauthorized",
      `${msg}. Enable the Buddy API in workspace settings and grant SANDBOX_READ, SANDBOX_WRITE and SANDBOX_MANAGE as needed.`,
      opts
    );
  if (status === 404 || /no such file|not found/i.test(msg))
    return new SandboxError("NotFound", msg, opts);
  if (
    status === 429 ||
    status === 402 ||
    code === "CONCURRENCY_LIMIT" ||
    /quota exceeded/i.test(msg)
  )
    return new SandboxError("QuotaExceeded", msg, { ...opts, retryable: true });
  if (status === 409) return new SandboxError("Conflict", msg, opts);
  if (
    status === 408 ||
    status === 504 ||
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    /timed?\s*out|timeout/i.test(msg)
  )
    return new SandboxError("Timeout", msg, opts);
  if (status === 400 || status === 422 || code === "VALIDATION_ERROR")
    return new SandboxError("Validation", msg, opts);
  return new SandboxError("Provider", msg, {
    ...opts,
    retryable: status !== undefined && status >= 500,
  });
}

export function mapBuddyState(
  data: Pick<Data, "status" | "setup_status">
): SandboxState {
  if (data.status === "FAILED" || data.setup_status === "FAILED")
    return "error";
  switch (data.status) {
    case "STARTING":
    case "RESTORING":
      return "creating";
    case "RUNNING":
      return data.setup_status === "INPROGRESS" ? "creating" : "running";
    case "STOPPING":
    case "STOPPED":
      return "stopped";
    default:
      return "unknown";
  }
}
export function encodeMetadata(
  metadata: Record<string, string> = {}
): string[] {
  return Object.entries(metadata).map(
    ([key, value]) =>
      `sbox:${Buffer.from(JSON.stringify([key, value])).toString("base64url")}`
  );
}
export function decodeMetadata(
  tags: readonly string[] = []
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tag of tags) {
    if (!tag.startsWith("sbox:")) continue;
    try {
      const pair: unknown = JSON.parse(
        Buffer.from(tag.slice(5), "base64url").toString()
      );
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string"
      )
        Object.defineProperty(out, pair[0], {
          value: pair[1],
          enumerable: true,
          configurable: true,
        });
    } catch {
      /* Ignore other users' malformed tags. */
    }
  }
  return out;
}
function info(data: Data): SandboxInfo {
  if (!data.id) throw failure("Buddy returned a sandbox without an id");
  return {
    id: data.id,
    name: data.identifier ?? data.name,
    provider: PROVIDER,
    state: mapBuddyState(data),
    metadata: decodeMetadata(data.tags),
    createdAt: data.create_date,
    raw: data,
  };
}
const SIZES = [
  "1x2",
  "2x4",
  "3x6",
  "4x8",
  "5x10",
  "6x12",
  "7x14",
  "8x16",
  "9x18",
  "10x20",
  "11x22",
  "12x24",
] as const;
function seconds(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0 || Math.ceil(ms / 1000) > 2_147_483_647)
    throw validation(
      "idleTimeoutMs must be a finite non-negative duration within Buddy's int32 seconds range"
    );
  return Math.ceil(ms / 1000);
}
function endpoint(
  port: number,
  privatePreview: boolean,
  opts: BuddyOptions
): WritableEndpoint {
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw validation("Preview port must be an integer from 1 to 65535");
  if (
    privatePreview &&
    (!opts.previewAuth?.username || !opts.previewAuth.password)
  )
    throw validation(
      "Private previews require previewAuth.username and previewAuth.password; Basic auth uses an Authorization header and cannot authenticate a browser WebSocket"
    );
  return {
    name: `sbox-${port}`,
    type: "HTTP",
    endpoint: `localhost:${port}`,
    http: privatePreview
      ? {
          auth_type: "BASIC",
          login: opts.previewAuth?.username,
          password: opts.previewAuth?.password,
        }
      : { auth_type: "NONE" },
  };
}
/** Validate every portable spec field before making a request. */
export function toBuddyConfig(
  spec: ResolvedSandboxSpec,
  opts: BuddyOptions = {}
): CreateSandboxConfig {
  if (spec.templateRef && spec.templateRef.provider !== PROVIDER)
    throw validation("templateRef belongs to another provider");
  if (
    spec.templateRef &&
    spec.template &&
    spec.template !== spec.templateRef.id
  )
    throw validation("Conflicting template and templateRef");
  if (spec.fromSnapshot && (spec.template || spec.templateRef))
    throw validation("Choose either fromSnapshot or template");
  if (
    spec.region &&
    spec.region !== (opts.region ?? process.env.BUDDY_REGION ?? "US")
  )
    throw validation(
      "Buddy region selects the API account. Create a buddy({ region }) provider for that region"
    );
  const os = spec.templateRef
    ? undefined
    : (spec.template ?? opts.os ?? "ubuntu:24.04");
  if (
    !spec.fromSnapshot &&
    !spec.templateRef &&
    os !== "ubuntu:22.04" &&
    os !== "ubuntu:24.04"
  )
    throw validation(
      "template must be ubuntu:22.04 or ubuntu:24.04; use fromSnapshot or a Buddy TemplateRef for snapshots"
    );
  if (spec.volumes?.length)
    throw validation(
      "Buddy uses a fixed persistent local disk; volume mounts are unsupported"
    );
  const r = spec.resources;
  if (
    r?.shmMB !== undefined ||
    r?.gpu !== undefined ||
    r?.gpuCount !== undefined
  )
    throw validation("Buddy cannot configure shmMB or GPUs");
  if (r?.diskMB !== undefined && r.diskMB !== DISK_MB)
    throw validation("Buddy has a fixed 50 GiB disk");
  for (const value of [r?.vcpus, r?.memoryMB])
    if (value !== undefined && (!Number.isFinite(value) || value <= 0))
      throw validation("CPU and memory must be finite positive numbers");
  const size =
    r && (r.vcpus !== undefined || r.memoryMB !== undefined)
      ? SIZES.find(
          (_, i) =>
            i + 1 >= (r.vcpus ?? 1) && (i + 1) * 2048 >= (r.memoryMB ?? 2048)
        )
      : undefined;
  if (r && (r.vcpus !== undefined || r.memoryMB !== undefined) && !size)
    throw validation("Buddy resources exceed 12 vCPU / 24 GiB");
  const lifecycle = spec.lifecycle;
  if (lifecycle?.maxAgeMs !== undefined || spec.ttlMs !== undefined)
    throw validation(
      "Buddy supports idleTimeoutMs only; maxAgeMs / ttlMs / setTimeout are hard-age limits and unsupported"
    );
  if (
    (lifecycle?.onIdle && lifecycle.onIdle !== "stop") ||
    (spec.onIdle && spec.onIdle !== "stop")
  )
    throw validation(
      "Buddy can only stop on idle, preserving disk but not memory"
    );
  if (lifecycle?.autoResume === false)
    throw validation(
      "Buddy always wakes on endpoint traffic; autoResume:false is unsupported"
    );
  if (
    spec.network &&
    (spec.network.mode !== "allow-all" ||
      spec.network.deny ||
      spec.network.inject?.length ||
      spec.network.domains?.length ||
      spec.network.cidrs?.length)
  )
    throw validation("Buddy does not support egress policies");
  assertEnvKeys(spec.env);
  const variables: NonNullable<CreateSandboxConfig["variables"]> =
    Object.entries(spec.env ?? {}).map(([key, value]) => ({
      key,
      value,
      type: "VAR",
    }));
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress" || secret.value === undefined)
      throw validation(
        "Buddy secrets require inline value and mode env; named vault references and egress secrets are unsupported"
      );
    const key = secret.envVar ?? secret.name;
    assertEnvKeys({ [key]: secret.value });
    if (variables.some((v) => v.key === key))
      throw validation(`Duplicate environment/secret variable: ${key}`);
    variables.push({ key, value: secret.value, type: "VAR", encrypted: true });
  }
  if (
    spec.name &&
    !/^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/.test(spec.name)
  )
    throw validation(
      "Buddy names must be valid identifiers: letters, digits, underscores, internal hyphens"
    );
  if (
    spec.previewVisibility === "private" &&
    (!opts.previewAuth?.username || !opts.previewAuth.password)
  )
    throw validation(
      "Private previews require previewAuth.username and previewAuth.password"
    );
  const name = spec.name ?? `sbox-${randomUUID()}`;
  return {
    name,
    identifier: name,
    ...(spec.fromSnapshot || spec.templateRef || !os ? {} : { os }),
    ...(size ? { resources: size } : {}),
    tags: [
      ...encodeMetadata(spec.metadata),
      ...(spec.previewVisibility === "private" ? ["sbox-private-preview"] : []),
    ],
    variables,
    ...(lifecycle?.idleTimeoutMs === undefined
      ? {}
      : { timeout: seconds(lifecycle.idleTimeoutMs) }),
    ...(spec.ports?.length
      ? {
          endpoints: spec.ports.map((port) =>
            endpoint(port, spec.previewVisibility === "private", opts)
          ),
        }
      : {}),
  };
}
function snapshotRef(snapshot: {
  id: string;
  data: ShortSnapshotView;
}): SnapshotRef {
  return {
    id: snapshot.id,
    name: snapshot.data.name,
    provider: PROVIDER,
    createdAt: snapshot.data.create_date,
    includesMemory: false,
    raw: snapshot.data,
  };
}
const TEMPLATE_PREFIX = "sbox-template:";
function templateRef(data: ShortSnapshotView): TemplateRef | undefined {
  if (
    !data.id ||
    data.status !== "CREATED" ||
    !data.name?.startsWith(TEMPLATE_PREFIX)
  )
    return undefined;
  try {
    const parsed: unknown = JSON.parse(data.name.slice(TEMPLATE_PREFIX.length));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    )
      return {
        id: data.id,
        provider: PROVIDER,
        name: parsed[0],
        cacheKey: parsed[1],
        createdAt: data.create_date,
        raw: data,
      };
  } catch {
    /* Not an adapter template. */
  }
  return undefined;
}

export function buddy(
  opts: BuddyOptions = {}
): SandboxProvider<BuddyCaps, BuddyRaw> {
  const connection = (): ConnectionConfig => {
    const config = {
      token: opts.token ?? process.env.BUDDY_TOKEN,
      workspace: opts.workspace ?? process.env.BUDDY_WORKSPACE,
      project: opts.project ?? process.env.BUDDY_PROJECT,
      region: opts.region ?? process.env.BUDDY_REGION,
      apiUrl: opts.apiUrl ?? process.env.BUDDY_API_URL,
    };
    assertSecureBaseUrl(config.apiUrl, {
      allow: opts.allowInsecureBaseUrl,
      option: "apiUrl",
      provider: PROVIDER,
    });
    if (!config.token || !config.workspace || !config.project)
      throw new SandboxError(
        "Unauthorized",
        "Set BUDDY_TOKEN, BUDDY_WORKSPACE and BUDDY_PROJECT. Enable the Buddy API in workspace settings.",
        { provider: PROVIDER }
      );
    if (
      config.region !== undefined &&
      config.region !== "US" &&
      config.region !== "EU" &&
      config.region !== "AS"
    )
      throw validation("BUDDY_REGION must be US, EU or AS");
    return { ...config, region: config.region };
  };
  const make = (box: BuddySandbox): DriverHandle<BuddyRaw> => {
    const processes = new Map<string, DriverProcess>();
    const commands = new Map<string, Promise<Command>>();
    const start = (
      cmd: string,
      options: ExecOptions,
      ctx?: CallContext
    ): DriverProcess => {
      if (options.user !== undefined)
        throw validation(
          "Buddy commands run as buddy; ExecOptions.user is unsupported"
        );
      assertEnvKeys(options.env);
      const signal =
        options.signal && ctx?.signal
          ? AbortSignal.any([options.signal, ctx.signal])
          : (options.signal ?? ctx?.signal);
      const aborted = () =>
        new SandboxError("Timeout", "Buddy command aborted", {
          provider: PROVIDER,
          aborted: true,
          cause: signal?.reason,
        });
      if (signal?.aborted) throw aborted();
      const queue = new AsyncQueue<OutputEvent>();
      const pending = commandRequest(cmd, options).then((command) => {
        if (signal?.aborted) throw aborted();
        return box.runCommand({
          command,
          runtime: "BASH",
          detached: true,
          output: null,
        });
      });
      let cancellation: Promise<void> | undefined;
      const cancel = () =>
        (cancellation ??= pending
          .then((command) => command.kill())
          .then(() => undefined));
      const abort = () => {
        queue.fail(aborted());
        void cancel().catch(() => undefined);
      };
      signal?.addEventListener("abort", abort, { once: true });
      const pid = pending.then((command) => {
        commands.set(command.id, pending);
        return command.id;
      });
      // Avoid an unhandled rejection if nobody reads pid after a failed start.
      void pid.catch(() => undefined);
      const stream: DriverProcess = {
        id: `pending-${randomUUID()}`,
        pid,
        [Symbol.asyncIterator]: () => queue.iterator(),
        async kill(signal) {
          if (signal && signal !== "SIGTERM" && signal !== "SIGKILL")
            throw validation(
              "Buddy cancellation accepts no custom signal; use SIGTERM or SIGKILL"
            );
          await cancel();
        },
      };
      void (async () => {
        try {
          const command = await pending;
          processes.set(command.id, stream);
          const stdout = new TextDecoder();
          const stderr = new TextDecoder();
          for await (const line of command.logs({ follow: true })) {
            let frame: unknown;
            try {
              frame = JSON.parse(line);
            } catch {
              throw failure(
                "Buddy command log contains an invalid output frame"
              );
            }
            if (
              typeof frame !== "object" ||
              frame === null ||
              !("type" in frame) ||
              !("data" in frame) ||
              typeof frame.data !== "string"
            )
              throw failure(
                "Buddy command log contains an invalid output frame"
              );
            if (frame.type === "timeout")
              throw new SandboxError(
                "Timeout",
                "Buddy command exceeded timeoutMs",
                { provider: PROVIDER }
              );
            if (frame.type === "error") throw failure(frame.data);
            if (frame.type !== "stdout" && frame.type !== "stderr")
              throw failure("Unknown Buddy output frame");
            const decoder = frame.type === "stdout" ? stdout : stderr;
            const data = decoder.decode(Buffer.from(frame.data, "base64"), {
              stream: true,
            });
            if (data) queue.push({ type: frame.type, data });
          }
          for (const [type, decoder] of [
            ["stdout", stdout],
            ["stderr", stderr],
          ] as const) {
            const data = decoder.decode();
            if (data) queue.push({ type, data });
          }
          const done = await command.wait();
          if (done.data.truncated)
            throw failure(
              "Buddy truncated command output; the result is incomplete"
            );
          if (done.data.failure_reason === "TIMEOUT")
            throw new SandboxError(
              "Timeout",
              done.data.error_message ?? "Buddy execution timed out",
              { provider: PROVIDER }
            );
          if (done.data.exit_code === undefined)
            throw failure(
              done.data.error_message ??
                `Buddy command ended without an exit code (${done.data.status})`
            );
          queue.push({ type: "exit", exitCode: done.data.exit_code });
          queue.close();
        } catch (error) {
          queue.fail(mapBuddyError(error) ?? error);
          // Losing or rejecting the log stream must not leave the remote job running.
          await cancel().catch(() => undefined);
        } finally {
          signal?.removeEventListener("abort", abort);
          const id = await pid.catch(() => undefined);
          if (id) {
            processes.delete(id);
            commands.delete(id);
          }
        }
      })();
      return stream;
    };
    const collect = async (cmd: string, options: ExecOptions = {}) => {
      let stderr = "";
      let stdout = "";
      let exitCode = -1;
      for await (const event of start(cmd, options)) {
        if (event.type === "exit") exitCode = event.exitCode;
        else if (event.type === "stdout") stdout += event.data;
        else stderr += event.data;
      }
      return { stdout, stderr, exitCode };
    };
    const checked = async (cmd: string) => {
      const r = await collect(cmd);
      if (r.exitCode !== 0)
        throw failure(r.stderr || `Command exited ${r.exitCode}`);
      return r.stdout;
    };
    const liveData = async () => {
      await box.refresh();
      return box.data;
    };
    const preview = (ep: Endpoint): Preview | undefined => {
      if (ep.type !== "HTTP" || !ep.endpoint_url) return undefined;
      const match = /^(?:localhost:|127\.0\.0\.1:)?(\d+)$/.exec(ep.endpoint);
      if (!match) return undefined;
      const port = Number(match[1]);
      const auth = ep.http?.auth_type;
      if (auth === "NONE")
        return { port, url: ep.endpoint_url, auth: { type: "public" } };
      if (
        auth === "BASIC" &&
        opts.previewAuth &&
        ep.name === `sbox-${port}` &&
        ep.http?.login === opts.previewAuth.username
      )
        return {
          port,
          url: ep.endpoint_url,
          auth: {
            type: "header",
            headers: {
              Authorization: `Basic ${Buffer.from(`${opts.previewAuth.username}:${opts.previewAuth.password}`).toString("base64")}`,
            },
          },
        };
      // BUDDY login and unknown Basic credentials cannot be represented truthfully.
      return undefined;
    };
    // Serialize endpoint read/replace operations within this handle.
    let endpointUpdate = Promise.resolve();
    const updateEndpoints = <T>(fn: () => Promise<T>): Promise<T> => {
      const result = endpointUpdate.then(fn);
      endpointUpdate = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };
    const preserveEndpoints = (endpoints: Endpoint[]): WritableEndpoint[] =>
      endpoints.map((ep) => {
        if (ep.type === "TLS")
          throw validation(
            "Cannot safely replace existing TLS endpoints: Buddy does not return their private keys. Manage endpoints through Buddy instead"
          );
        if (ep.http?.auth_type !== "BASIC") return ep;
        if (
          !/^sbox-\d+$/.test(ep.name) ||
          !opts.previewAuth ||
          ep.http.login !== opts.previewAuth.username
        )
          throw validation(
            "Cannot safely replace an existing Basic-auth endpoint without its credentials. Use the same previewAuth or manage endpoints through Buddy"
          );
        return {
          ...ep,
          http: { ...ep.http, password: opts.previewAuth.password },
        };
      });
    const expose = (port: number, privatePort = false): Promise<Preview> =>
      updateEndpoints(async () => {
        const desired = endpoint(
          port,
          privatePort ||
            box.data.tags?.includes("sbox-private-preview") === true,
          opts
        );
        const data = await liveData();
        const old = data.endpoints ?? [];
        const collision = old.find(
          (ep) => ep.name === desired.name && ep.endpoint !== desired.endpoint
        );
        if (collision)
          throw new SandboxError(
            "Conflict",
            `Endpoint ${desired.name} already exists for another target`,
            { provider: PROVIDER }
          );
        await box.update({
          endpoints: [
            ...preserveEndpoints(old.filter((ep) => ep.name !== desired.name)),
            desired,
          ],
        });
        const ep = box.data.endpoints?.find(
          (item) => item.name === desired.name
        );
        const result = ep && preview(ep);
        if (!result)
          throw failure(
            "Buddy did not return the HTTP endpoint URL and expected authentication"
          );
        return result;
      });
    const handle: DriverHandle<BuddyRaw> = {
      id: box.initializedId,
      name: box.data.identifier ?? box.data.name,
      raw: box,
      getInfo: async () => info(await liveData()),
      destroy: async () => {
        await box.destroy();
      },
      exec: start,
      async spawn(cmd, options, ctx) {
        const process = start(cmd, options, ctx);
        const id = await process.pid;
        return { ...process, id };
      },
      async connectProcess(id) {
        const process = processes.get(id);
        if (!process)
          throw new SandboxError(
            "NotFound",
            "Only processes started on this handle can be reattached with split output",
            { provider: PROVIDER }
          );
        return { ...process, id };
      },
      async killProcess(id, signal) {
        if (signal && signal !== "SIGTERM" && signal !== "SIGKILL")
          throw validation("Buddy supports cancellation, not custom signals");
        const pending = commands.get(id);
        const command = pending
          ? await pending
          : (await box.listCommands()).find((c) => c.id === id);
        if (!command)
          throw new SandboxError(
            "NotFound",
            `Command ${id} not found in Buddy's retained history`,
            { provider: PROVIDER }
          );
        await command.kill();
      },
      async listProcesses() {
        return (await box.listCommands())
          .filter((c) => c.data.status === "INPROGRESS")
          .map((c) => ({ id: c.id, cmd: userCommand(c.data.command) }));
      },
      async readFile(path) {
        if (
          (await handle.stat!(path, { attempt: 1, fetch: globalThis.fetch }))
            .type === "dir"
        )
          throw validation(
            "files.read/download accepts files, not Buddy directory archives"
          );
        return new Uint8Array(await box.fs.downloadFile(path));
      },
      writeFile: async (path, data) => {
        await box.fs.uploadFile(Buffer.from(data), path);
      },
      upload: async (path, data) => {
        await box.fs.uploadFile(Buffer.from(await bytes(data)), path);
      },
      listDir: async (path) =>
        (await box.fs.listFiles(path)).map((f) => ({
          name: f.name,
          path: f.path,
          type: f.type === "DIR" ? "dir" : "file",
        })),
      async stat(path) {
        const abs = posix.resolve("/buddy", path);
        if (abs === "/") return { path, type: "dir", size: 0 };
        const entry = (await box.fs.listFiles(posix.dirname(abs))).find(
          (f) =>
            posix.normalize(f.path) === abs || f.name === posix.basename(abs)
        );
        if (!entry)
          throw new SandboxError("NotFound", `File ${path} not found`, {
            provider: PROVIDER,
          });
        return {
          path,
          type: entry.type === "DIR" ? "dir" : "file",
          size: Number(entry.size ?? 0),
        };
      },
      async mkdir(path, recursive) {
        if (!recursive) {
          await box.fs.createFolder(path);
          return;
        }
        const abs = posix.resolve("/buddy", path);
        let current = "";
        for (const part of abs.split("/").filter(Boolean)) {
          current += `/${part}`;
          try {
            await box.fs.createFolder(current);
          } catch (error) {
            if (mapBuddyError(error)?.code !== "Conflict") throw error;
          }
        }
      },
      async remove(path, recursive) {
        try {
          if (
            !recursive &&
            (await handle.stat!(path, { attempt: 1, fetch: globalThis.fetch }))
              .type === "dir" &&
            (await box.fs.listFiles(path)).length
          )
            throw validation("Directory is not empty; pass recursive:true");
          await box.fs.deleteFile(path);
        } catch (error) {
          if (mapBuddyError(error)?.code !== "NotFound") throw error;
        }
      },
      rename: async (from, to) => {
        await checked(`mv -- ${shellQuote(from)} ${shellQuote(to)}`);
      },
      stop: async () => {
        await box.stop();
      },
      resume: async () => {
        await box.start();
      },
      exposePort: (port, options) => expose(port, options.private),
      unexposePort: (port) =>
        updateEndpoints(async () => {
          const desired = endpoint(port, false, opts);
          const data = await liveData();
          const old = data.endpoints ?? [];
          if (
            old.some(
              (ep) =>
                ep.name === desired.name && ep.endpoint !== desired.endpoint
            )
          )
            throw new SandboxError(
              "Conflict",
              "The named endpoint belongs to another target",
              { provider: PROVIDER }
            );
          await box.update({
            endpoints: preserveEndpoints(
              old.filter((ep) => ep.name !== desired.name)
            ),
          });
        }),
      async listPorts() {
        return (
          (await liveData()).endpoints?.flatMap((ep) => {
            const p = preview(ep);
            return p ? [p] : [];
          }) ?? []
        );
      },
      async snapshot(options) {
        if (options.mode === "memory")
          throw validation("Buddy snapshots capture disk only");
        const snap = await box.createSnapshot({ name: options.name });
        await snap.waitUntilReady();
        return snapshotRef(snap);
      },
      async listSnapshots() {
        return (await box.listSnapshots())
          .filter((s) => s.data.status === "CREATED")
          .map(snapshotRef);
      },
      deleteSnapshot: async (id) => {
        await box.deleteSnapshot(id);
      },
      async fork(count) {
        const { Sandbox } = await load();
        const made: BuddySandbox[] = [];
        try {
          for (let i = 0; i < count; i++)
            made.push(
              await Sandbox.clone(box.initializedId, {
                wait: false,
                connection: connection(),
                name: `sbox-fork-${randomUUID()}`,
              })
            );
          for (const child of made) {
            await child.waitUntilReady();
            await child.waitUntilRunning();
          }
          return made.map(make);
        } catch (error) {
          await Promise.allSettled(made.map((child) => child.destroy()));
          throw error;
        }
      },
      async runCode(code, options) {
        const language = options.language ?? "python";
        const command =
          language === "python"
            ? `python3 -c ${shellQuote(code)}`
            : language === "javascript"
              ? `node -e ${shellQuote(code)}`
              : language === "typescript"
                ? `tsx -e ${shellQuote(code)}`
                : undefined;
        if (!command)
          throw validation(
            `Unsupported language ${language}; use python, javascript or typescript`
          );
        const r = await collect(command);
        if (r.stdout) options.onStdout?.(r.stdout);
        if (r.stderr) options.onStderr?.(r.stderr);
        return {
          results: [],
          logs: {
            stdout: r.stdout ? [r.stdout] : [],
            stderr: r.stderr ? [r.stderr] : [],
          },
          ...(r.exitCode === 0
            ? {}
            : {
                error: {
                  name: "ExecutionError",
                  value: r.stderr || `exit ${r.exitCode}`,
                  traceback: r.stderr,
                },
              }),
        };
      },
    };
    return handle;
  };
  const create = async (
    spec: ResolvedSandboxSpec,
    ctx: CallContext
  ): Promise<DriverHandle<BuddyRaw>> => {
    ctx.signal?.throwIfAborted();
    let resolved = spec;
    if (
      spec.template &&
      !spec.templateRef &&
      spec.template !== "ubuntu:22.04" &&
      spec.template !== "ubuntu:24.04"
    ) {
      if (spec.fromSnapshot)
        throw validation("Choose either fromSnapshot or template");
      // Validate the remaining portable spec before the read-only registry lookup.
      toBuddyConfig({ ...spec, template: undefined }, opts);
      const ref = await provider.templates!.lookup(spec.template, ctx);
      if (!ref)
        throw validation(
          "Unknown Buddy template; choose Ubuntu, a built snapshot template id/alias, or use fromSnapshot"
        );
      resolved = { ...spec, template: ref.id, templateRef: ref };
    }
    let config = toBuddyConfig(resolved, opts);
    const conn = connection();
    const { Sandbox } = await load();
    const key = ctx.idempotencyKey ?? spec.idempotencyKey;
    if (key && !spec.name) {
      const identifier = `sbox-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
      config = { ...config, name: identifier, identifier };
    }
    // A box found by identifier may still be booting (a racing attempt) or
    // stopped (idle timeout), so bring it to RUNNING before handing it out.
    const reuse = async (): Promise<DriverHandle<BuddyRaw>> => {
      const existing = await Sandbox.getByIdentifier(config.identifier!, {
        connection: conn,
      });
      ctx.signal?.throwIfAborted();
      await existing.refresh();
      const { status } = existing.data;
      if (status === "STOPPING") await existing.waitUntilStopped();
      if (status === "STOPPING" || status === "STOPPED") await existing.start();
      else {
        await existing.waitUntilReady();
        await existing.waitUntilRunning();
      }
      return make(existing);
    };
    if (key || spec.name) {
      try {
        return await reuse();
      } catch (error) {
        if (mapBuddyError(error)?.code !== "NotFound") throw error;
      }
    }
    const snapshot = resolved.fromSnapshot ?? resolved.templateRef?.id;
    try {
      ctx.signal?.throwIfAborted();
      const box = snapshot
        ? await Sandbox.createFromSnapshot(snapshot, {
            ...config,
            connection: conn,
            wait: false,
          })
        : await Sandbox.create({ ...config, connection: conn, wait: false });
      try {
        await box.waitUntilReady();
        await box.waitUntilRunning();
        ctx.signal?.throwIfAborted();
        return make(box);
      } catch (error) {
        try {
          await box.destroy();
        } catch (cleanup) {
          // The VM still exists: a retry must not pile another one on top.
          throw new SandboxError(
            "Provider",
            `Buddy readiness failed and cleanup of ${box.initializedId} failed: ${String(cleanup)}`,
            { provider: PROVIDER, retryable: false }
          );
        }
        throw error;
      }
    } catch (error) {
      if ((key || spec.name) && mapBuddyError(error)?.code === "Conflict")
        return await reuse();
      throw error;
    }
  };
  const provider: SandboxProvider<BuddyCaps, BuddyRaw> = {
    name: PROVIDER,
    capabilities: BUDDY_CAPS,
    mapError: mapBuddyError,
    flags: BUDDY_FLAGS,
    create,
    getOrCreate: create,
    async connect(id) {
      const { Sandbox } = await load();
      return make(await Sandbox.getById(id, { connection: connection() }));
    },
    async *list(filter) {
      if (filter?.limit !== undefined && filter.limit <= 0) return;
      const { Sandbox } = await load();
      const config = { connection: connection() };
      let count = 0;
      for (const row of await Sandbox.list(config)) {
        if (!row.id) throw failure("Buddy list returned a row without an id");
        let box: BuddySandbox;
        try {
          box = await Sandbox.getById(row.id, config);
        } catch (error) {
          // Deleted between the list and the hydrating read.
          if (mapBuddyError(error)?.code === "NotFound") continue;
          throw error;
        }
        const entry = info(box.data);
        if (filter?.state && filter.state !== entry.state) continue;
        if (
          filter?.metadata &&
          Object.entries(filter.metadata).some(
            ([k, v]) => entry.metadata[k] !== v
          )
        )
          continue;
        yield entry;
        if (filter?.limit !== undefined && ++count >= filter.limit) return;
      }
    },
    async verify() {
      const { Sandbox } = await load();
      const conn = connection();
      try {
        await Sandbox.list({ connection: conn });
        return { account: `${conn.workspace}/${conn.project}` };
      } catch (error) {
        throw mapBuddyError(error) ?? error;
      }
    },
    templates: {
      async build(spec, options) {
        if (!spec.source.snapshot)
          throw validation(
            "Buddy template builds accept snapshot sources only; Docker images and Dockerfiles are unsupported"
          );
        if (
          spec.user !== undefined ||
          spec.startCmd !== undefined ||
          spec.env !== undefined ||
          spec.resources !== undefined ||
          spec.workdir !== undefined
        )
          throw validation(
            "Buddy disk snapshots cannot persist template env, resources, workdir, user or startCmd; pass env/resources when creating the sandbox"
          );
        const config = toBuddyConfig(
          {
            fromSnapshot: spec.source.snapshot,
            resources: spec.resources,
            env: spec.env,
          },
          opts
        );
        options.signal?.throwIfAborted();
        options.onEvent({ type: "status", status: "building" });
        const { Sandbox } = await load();
        const box = await Sandbox.createFromSnapshot(spec.source.snapshot, {
          ...config,
          app_dir: spec.workdir,
          connection: connection(),
          wait: false,
        });
        try {
          await box.waitUntilReady();
          await box.waitUntilRunning();
          options.signal?.throwIfAborted();
          if (spec.readyCmd) {
            const result = await box.exec({
              command: spec.readyCmd,
              runtime: "BASH",
            });
            if (result.exit_code !== 0)
              throw failure(result.stderr ?? "Template readyCmd failed");
          }
          const snapshot = await box.createSnapshot({
            name: TEMPLATE_PREFIX + JSON.stringify([spec.name, spec.cacheKey]),
          });
          await snapshot.waitUntilReady();
          const ref = templateRef(snapshot.data);
          if (!ref)
            throw failure("Buddy returned an invalid template snapshot");
          options.onEvent({ type: "status", status: "ready" });
          return ref;
        } finally {
          await box.destroy();
        }
      },
      async lookup(key) {
        const { Sandbox } = await load();
        for (const data of await Sandbox.listSnapshots({
          connection: connection(),
        })) {
          const ref = templateRef(data);
          if (
            ref &&
            (ref.id === key || ref.name === key || ref.cacheKey === key)
          )
            return ref;
        }
        return undefined;
      },
      async *list() {
        const { Sandbox } = await load();
        for (const data of await Sandbox.listSnapshots({
          connection: connection(),
        })) {
          const ref = templateRef(data);
          if (ref) yield ref;
        }
      },
      async delete(id) {
        const { Sandbox } = await load();
        await Sandbox.deleteSnapshot(id, { connection: connection() });
      },
    },
  };
  return provider;
}
