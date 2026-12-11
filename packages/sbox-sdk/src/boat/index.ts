/** Boat hosted Ubuntu VMs. Requires the optional peer `@boatdev/sdk`. */
import type {
  BoatApi,
  CreateSandboxRequest,
  NetworkPolicyRequest,
  SandboxNetwork,
  Sandbox as BoatSandbox,
  SavedSnapshot,
} from "@boatdev/sdk";

import { AsyncQueue, defineProvider, SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverExec,
  DriverHandle,
  DriverTemplates,
  EgressPolicy,
  ExecOptions,
  FileBody,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  ResourceSpec,
  SandboxInfo,
  SandboxState,
  SnapshotRef,
  TemplateRef,
} from "../adapter/index.js";
import { requireOptions } from "../internal/options.js";

type Mod = typeof import("@boatdev/sdk");
export interface BoatRaw {
  api: BoatApi;
  sandboxId: string;
}
export interface BoatOptions {
  apiKey: string;
  baseUrl?: string;
  /** Default machine size. Resource requests select the smallest fitting size. */
  type?: CreateSandboxRequest["type"];
  environment?: string;
  /** Defaults to true: exclude account credentials from new VMs. */
  noEnv?: boolean;
  /** Bound waits for ready, saved snapshots, stop and deletion. Default 10 minutes. */
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}
export const BOAT_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "native",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "unsupported",
  fork: "emulated",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "unsupported",
  pause: "native",
  privatePreview: "native",
  proxiedFetch: "emulated",
  pty: "unsupported",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "native",
  ssh: "native",
  statefulKernel: "unsupported",
  stdin: "unsupported",
  stop: "native",
  streaming: "native",
  templateBuild: "emulated",
  volumes: "unsupported",
} as const satisfies CapabilityMap;
export type BoatCaps = typeof BOAT_CAPS;
const bad = (message: string) =>
  new SandboxError("Validation", message, { provider: "boat" });
const failure = (message: string) =>
  new SandboxError("Provider", message, { provider: "boat" });

const responseCodes = new WeakMap<Response, string>();
export function mapBoatError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!(error instanceof Error)) return undefined;
  // Generated transport errors wrap the original AbortError/TimeoutError.
  if (error.name === "FetchError" && error.cause instanceof Error)
    return mapBoatError(error.cause);
  if (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    /timed? ?out/i.test(error.message)
  ) {
    return new SandboxError("Timeout", error.message, {
      cause: error,
      provider: "boat",
      aborted: error.name === "AbortError",
    });
  }
  const response =
    "response" in error && error.response instanceof Response
      ? error.response
      : undefined;
  const status = response?.status;
  const nativeCode = response ? responseCodes.get(response) : undefined;
  const code =
    status === 401 || status === 403
      ? "Unauthorized"
      : status === 404
        ? "NotFound"
        : status === 409
          ? "Conflict"
          : status === 402 ||
              status === 429 ||
              /quota|rate.limit/i.test(error.message)
            ? "QuotaExceeded"
            : status === 408 || status === 504
              ? "Timeout"
              : status === 400 || status === 422
                ? "Validation"
                : "Provider";
  return new SandboxError(
    code,
    nativeCode ? `${error.message}: ${nativeCode}` : error.message,
    {
      cause: error,
      provider: "boat",
      status,
      ...(status === 409
        ? { retryable: nativeCode === "idempotency_in_progress" }
        : {}),
    }
  );
}
export function mapBoatState(state: BoatSandbox["state"]): SandboxState {
  switch (state) {
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
      return "creating";
    case "ready":
    case "idle":
    case "running":
      return "running";
    case "archiving":
      return "suspending";
    case "archived":
      return "stopped";
    case "cancelled":
      return "destroyed";
    case "error":
      return "error";
    default: {
      const exhaustive: never = state;
      void exhaustive;
      return "unknown";
    }
  }
}
function info(s: BoatSandbox): SandboxInfo {
  return {
    id: s.id,
    name: s.name,
    state: mapBoatState(s.state),
    metadata: s.labels ?? {},
    provider: "boat",
    raw: s,
    ...(s.createdAt ? { createdAt: s.createdAt } : {}),
  };
}
export function boatNetwork(policy: EgressPolicy): NetworkPolicyRequest {
  if (
    policy.deny?.domains?.length ||
    policy.deny?.cidrs?.length ||
    policy.inject?.length
  )
    throw bad("Boat cannot map deny rules or credential injection");
  if (
    policy.mode === "allow-list" &&
    !(policy.domains?.length || policy.cidrs?.length)
  )
    throw bad("Boat allow-list needs at least one domain or public IP/CIDR");
  return {
    mode:
      policy.mode === "allow-all"
        ? "open"
        : policy.mode === "block-all"
          ? "deny"
          : "allow",
    ...(policy.mode === "allow-list"
      ? { allow: [...(policy.domains ?? []), ...(policy.cidrs ?? [])] }
      : {}),
  };
}
function ttl(ms: number): number | null {
  if (!Number.isFinite(ms) || ms < 0 || ms > 30 * 86_400_000)
    throw bad("Boat TTL must be 0 through 30 days");
  return ms === 0 ? null : Math.ceil(ms / 1000);
}
/** Boat machine types, smallest first. Resource requests snap to the first fit. */
const BOAT_MACHINE_TYPES = [
  { type: "small", cpu: 2, ram: 4096, disk: 51 * 1024 },
  { type: "default", cpu: 4, ram: 8192, disk: 51 * 1024 },
  { type: "large", cpu: 8, ram: 16_384, disk: 111 * 1024 },
  { type: "xlarge", cpu: 16, ram: 32_768, disk: 251 * 1024 },
] as const satisfies readonly {
  type: NonNullable<CreateSandboxRequest["type"]>;
  cpu: number;
  ram: number;
  disk: number;
}[];
const boatSize = (i: number): ResourceSpec => {
  const t = BOAT_MACHINE_TYPES[i]!;
  return { diskMB: t.disk, memoryMB: t.ram, vcpus: t.cpu };
};
export function boatCreateSpec(
  spec: ResolvedSandboxSpec,
  opts: BoatOptions
): CreateSandboxRequest {
  if (spec.region) throw bad("Boat has no API region selector");
  if (spec.volumes?.length) throw bad("Boat does not support volume mounts");
  if (
    spec.resources?.shmMB !== undefined ||
    spec.resources?.gpu !== undefined ||
    spec.resources?.gpuCount !== undefined
  )
    throw bad("Boat does not support shm or GPU configuration");
  if (
    spec.lifecycle?.idleTimeoutMs !== undefined ||
    spec.lifecycle?.autoResume === true ||
    spec.lifecycle?.onIdle === "destroy"
  )
    throw bad(
      "Boat supports wall-clock auto-stop only, without idle timeout, auto-resume or auto-delete"
    );
  if (spec.templateRef && spec.templateRef.provider !== "boat")
    throw bad("Boat requires a Boat saved snapshot");
  const from = spec.fromSnapshot ?? spec.template ?? spec.templateRef?.id;
  if (spec.fromSnapshot && (spec.template || spec.templateRef))
    throw bad("Choose a template or fromSnapshot");
  const env = { ...spec.env };
  for (const s of spec.secrets ?? []) {
    if (s.mode === "egress" || s.value === undefined)
      throw bad(
        "Boat accepts inline env secrets only; account vault references cannot be resolved"
      );
    env[s.envVar ?? s.name] = s.value;
  }
  const r = spec.resources;
  let type = opts.type;
  if (r && [r.vcpus, r.memoryMB, r.diskMB].some((v) => v !== undefined)) {
    for (const v of [r.vcpus, r.memoryMB, r.diskMB])
      if (v !== undefined && (!Number.isFinite(v) || v <= 0))
        throw bad("Boat resources must be positive");
    type = BOAT_MACHINE_TYPES.find(
      (s) =>
        s.cpu >= (r.vcpus ?? 0) &&
        s.ram >= (r.memoryMB ?? 0) &&
        s.disk >= (r.diskMB ?? 0)
    )?.type;
    if (!type) throw bad("Boat request exceeds xlarge resources");
  }
  if (spec.name !== undefined && (!spec.name || spec.name.length > 120))
    throw bad("Boat names must contain 1 through 120 characters");
  const envEntries = Object.entries(env);
  const reserved = new Set([
    "ASCII_TOKEN",
    "ASCII_API_URL",
    "AGENT_ID",
    "PRODUCT_MODE",
    "ENVIRONMENT_ID",
    "BOAT_ID",
    "SERVICE_PREVIEW_TOKEN",
    "BOAT_CLI_TOKEN",
  ]);
  if (
    envEntries.length > 100 ||
    envEntries.some(
      ([k, v]) =>
        !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) ||
        reserved.has(k) ||
        v.includes("\0")
    ) ||
    new TextEncoder().encode(envEntries.map(([k, v]) => `${k}=${v}\0`).join(""))
      .length >
      64 * 1024
  )
    throw bad(
      "Boat env must use non-reserved valid keys, at most 100 variables and 64 KiB total"
    );
  if (spec.ports?.some((p) => !Number.isInteger(p) || p < 1 || p > 65_535))
    throw bad("Invalid Boat port");
  const labels = spec.metadata ?? {};
  if (
    Object.keys(labels).length > 20 ||
    Object.entries(labels).some(
      ([k, v]) =>
        !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,62}$/.test(k) ||
        new TextEncoder().encode(v).length > 256
    )
  )
    throw bad(
      "Boat labels require valid keys, at most 20 labels and 256-byte values"
    );
  return {
    ...(from ? { from } : {}),
    ...(type ? { type } : {}),
    ...(spec.name ? { name: spec.name } : {}),
    labels,
    env,
    noEnv: opts.noEnv ?? true,
    ...(opts.environment ? { environment: opts.environment } : {}),
    ...(spec.network ? { network: boatNetwork(spec.network) } : {}),
    ...(spec.lifecycle?.maxAgeMs === undefined
      ? {}
      : { ttlSeconds: ttl(spec.lifecycle.maxAgeMs) }),
    ...(spec.ports?.length
      ? {
          hostedPorts: spec.ports.map((port) => ({
            port,
            _public: spec.previewVisibility === "public",
          })),
        }
      : {}),
  };
}
export function boatPreview(
  url: string,
  port: number,
  isPrivate: boolean
): Preview {
  const parsed = new URL(url);
  const token = parsed.searchParams.get("_token");
  if (isPrivate && !token)
    throw failure("Boat returned a private preview without _token");
  parsed.searchParams.delete("_token");
  return {
    url: parsed.toString(),
    port,
    auth: token
      ? { type: "query", param: "_token", token }
      : { type: "public" },
  };
}
function snapshotRef(s: SavedSnapshot): SnapshotRef {
  return {
    id: s.name,
    provider: "boat",
    name: s.name,
    createdAt: s.createdAt,
    includesMemory: false,
    raw: s,
  };
}
/** Full SHA-256 encoded without truncation, within Boat's 63-character name limit. */
export function boatTemplateName(cacheKey: string): string {
  if (!/^[a-f0-9]{64}$/.test(cacheKey))
    throw bad("Invalid Boat template cache key");
  return `sbox-t-${BigInt(`0x${cacheKey}`).toString(36)}`;
}
function templateRef(s: SavedSnapshot): TemplateRef {
  const encoded = /^sbox-t-([a-z0-9]{1,50})$/.exec(s.name)?.[1];
  const hex = encoded
    ? [...encoded]
        .reduce((n, c) => n * 36n + BigInt(Number.parseInt(c, 36)), 0n)
        .toString(16)
        .padStart(64, "0")
    : undefined;
  return {
    id: s.name,
    name: s.name,
    provider: "boat",
    raw: s,
    createdAt: s.createdAt,
    ...(hex?.length === 64 ? { cacheKey: hex } : {}),
  };
}
async function bytes(body: FileBody): Promise<Uint8Array> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export const boat = defineProvider<BoatCaps, BoatRaw, BoatOptions>(
  (opts = {} as BoatOptions) => {
    requireOptions("boat", opts, { apiKey: "BOAT_API_KEY" });
    let mod: Promise<Mod> | undefined;
    const load = () => (mod ??= import("@boatdev/sdk"));
    const apiFor = async (ctx: CallContext) => {
      const m = await load();
      return new m.BoatApi(
        new m.Configuration({
          accessToken: opts.apiKey,
          basePath: opts.baseUrl ?? "https://boat.dev/api/v1",
          fetchApi: async (input, init) => {
            const response = await ctx.fetch(input, init);
            // ResponseError only holds Response. Read 409 metadata at the fetch
            // boundary, without cloning successful command streams in middleware.
            if (response.status === 409) {
              const body: unknown = await response
                .clone()
                .json()
                .catch(() => undefined);
              if (body && typeof body === "object" && "error" in body) {
                const error = body.error;
                if (
                  error &&
                  typeof error === "object" &&
                  "code" in error &&
                  typeof error.code === "string"
                )
                  responseCodes.set(response, error.code);
              }
            }
            return response;
          },
        })
      );
    };
    // Use a disposable timer and a race as well as the transport signal: even
    // a transport that ignores abort cannot hold a lifecycle call open forever.
    const deadline = async <T>(
      signal: AbortSignal | undefined,
      run: (signal: AbortSignal) => Promise<T>,
      timeoutMs = opts.waitTimeoutMs ?? 600_000
    ): Promise<T> => {
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timer = setTimeout(
        () =>
          controller.abort(
            new SandboxError("Timeout", "Boat operation deadline exceeded", {
              provider: "boat",
            })
          ),
        timeoutMs
      );
      let rejectAbort: () => void = () => undefined;
      try {
        controller.signal.throwIfAborted();
        return await Promise.race([
          new Promise<never>((_resolve, reject) => {
            rejectAbort = () => reject(controller.signal.reason);
            controller.signal.addEventListener("abort", rejectAbort, {
              once: true,
            });
          }),
          run(controller.signal),
        ]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        controller.signal.removeEventListener("abort", rejectAbort);
      }
    };
    const delay = (signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, opts.pollIntervalMs ?? 1000);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    const wait = async <T>(
      read: (signal: AbortSignal) => Promise<T>,
      done: (value: T) => boolean,
      signal: AbortSignal
    ): Promise<T> => {
      for (;;) {
        signal.throwIfAborted();
        const value = await read(signal);
        signal.throwIfAborted();
        if (done(value)) return value;
        await delay(signal);
      }
    };
    const ready = (api: BoatApi, id: string, signal?: AbortSignal) =>
      deadline(signal, (operationSignal) =>
        wait(
          (pollSignal) => api.get({ sandboxId: id }, { signal: pollSignal }),
          (r) => {
            if (r.sandbox.state === "error" || r.sandbox.state === "cancelled")
              throw failure(
                r.sandbox.error ?? `Boat sandbox ${r.sandbox.state}`
              );
            return mapBoatState(r.sandbox.state) === "running";
          },
          operationSignal
        )
      );
    // Internal allocations cannot rely on the public create retry loop. Replay
    // the identical body with one key per allocation, as Boat v1 documents.
    const createOwned = async (
      api: BoatApi,
      body: CreateSandboxRequest,
      signal?: AbortSignal
    ) => {
      signal?.throwIfAborted();
      const key = crypto.randomUUID();
      try {
        return await deadline(undefined, async (recoverySignal) => {
          let last: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              // Keep recovery independent of caller cancellation so an accepted
              // VM can be identified and deleted by the caller's cleanup.
              return await deadline(
                recoverySignal,
                (requestSignal) =>
                  api.create(
                    { createSandboxRequest: body, idempotencyKey: key },
                    { signal: requestSignal }
                  ),
                Math.max(1, Math.floor((opts.waitTimeoutMs ?? 600_000) / 3))
              );
            } catch (error) {
              last = error;
              if (!mapBoatError(error)?.retryable) throw error;
            }
            if (attempt < 2) await delay(recoverySignal);
          }
          throw last instanceof Error ? last : new Error(String(last));
        });
      } catch (error) {
        if (!mapBoatError(error)?.retryable) throw error;
        throw new SandboxError(
          "Provider",
          `Boat create completion unconfirmed; recovery key ${key}. Retry the identical body with this key within 24 hours to locate the accepted VM.`,
          {
            provider: "boat",
            // Env may carry inline secrets: keep the keys, never the values.
            cause: {
              error,
              idempotencyKey: key,
              createSandboxRequest: body.env
                ? {
                    ...body,
                    env: Object.fromEntries(
                      Object.keys(body.env).map((k) => [k, "[redacted]"])
                    ),
                  }
                : body,
            },
            retryable: false,
          }
        );
      }
    };
    const save = async (
      api: BoatApi,
      sandboxId: string,
      name: string,
      signal?: AbortSignal
    ): Promise<SavedSnapshot> => {
      if (
        !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ||
        [
          "latest",
          "tree",
          "pull",
          "rm",
          "save",
          "current",
          "self",
          "new",
        ].includes(name)
      )
        throw bad(
          "Boat saved snapshot names require 1-63 lowercase letters, digits or dashes and cannot use reserved names"
        );
      return deadline(signal, async (operationSignal) => {
        // v1 has no conditional save or per-save generation token. Refuse an
        // existing name rather than mistake the old ready artifact for this save.
        let exists = false;
        try {
          await api.getSavedSnapshot({ name }, { signal: operationSignal });
          exists = true;
        } catch (error) {
          if (mapBoatError(error)?.code !== "NotFound") throw error;
        }
        if (exists)
          throw new SandboxError(
            "Conflict",
            "Boat snapshot name already exists; use a new name to capture fresh disk",
            { provider: "boat", retryable: false }
          );
        await api.saveSavedSnapshot(
          { savedSnapshotSaveRequest: { sandboxId, name } },
          { signal: operationSignal }
        );
        return (
          await wait(
            (pollSignal) =>
              api.getSavedSnapshot({ name }, { signal: pollSignal }),
            (r) => {
              if (r.snapshot.sourceSandboxId !== sandboxId)
                throw failure(
                  "Boat snapshot source changed; save completion unconfirmed"
                );
              if (r.snapshot.status === "failed")
                throw failure(r.snapshot.error ?? "Boat snapshot failed");
              return r.snapshot.status === "ready" && !!r.snapshot.snapshotId;
            },
            operationSignal
          )
        ).snapshot;
      });
    };
    const deleteVm = (api: BoatApi, id: string, signal?: AbortSignal) =>
      deadline(signal, async (operationSignal) => {
        let response;
        try {
          response = await api.deleteSandbox(
            { sandboxId: id, xAsciiConfirmDelete: id },
            { signal: operationSignal }
          );
        } catch (error) {
          // Only the DELETE's 404 establishes an already-absent target.
          if (mapBoatError(error)?.code === "NotFound") return;
          throw error;
        }
        if (response.operation.status === "completed") return;
        await wait(
          async (pollSignal) => {
            try {
              return await api.getDeletionOperation(
                { operationId: response.operation.id },
                { signal: pollSignal }
              );
            } catch (error) {
              if (mapBoatError(error)?.code === "NotFound")
                throw failure(
                  "Boat deletion completion unconfirmed: deletion operation not found"
                );
              throw error;
            }
          },
          (value) => value.operation.status === "completed",
          operationSignal
        );
      });
    const makeHandle = (
      api: BoatApi,
      sandbox: BoatSandbox,
      visibility?: "public" | "private",
      knownEnv?: Record<string, string>
    ): DriverHandle<BoatRaw> => {
      const id = sandbox.id;
      const start = (
        cmd: string,
        o: ExecOptions,
        existingPid?: string
      ): DriverExec => {
        if (o.signal?.aborted)
          throw new SandboxError("Timeout", "Boat command aborted", {
            provider: "boat",
            aborted: true,
          });
        if (o.user || o.stdin !== undefined)
          throw bad("Boat command user and stdin are unsupported");
        if (
          o.timeoutMs !== undefined &&
          (!Number.isFinite(o.timeoutMs) ||
            o.timeoutMs <= 0 ||
            o.timeoutMs > 600_000)
        )
          throw bad("Boat native command timeout must be >0 and <=600000 ms");
        const q = new AsyncQueue<OutputEvent>();
        const controller = new AbortController();
        // Keep the start response readable after caller cancellation: it contains
        // the process id needed to terminate a command that already reached Boat.
        const nativePid = existingPid
          ? Promise.resolve(existingPid)
          : api
              .command(
                {
                  sandboxId: id,
                  commandRequest: {
                    command: cmd,
                    detached: true,
                    ...(o.cwd ? { cwd: o.cwd } : {}),
                    ...(o.timeoutMs
                      ? { timeoutSeconds: Math.ceil(o.timeoutMs / 1000) }
                      : {}),
                  },
                },
                { signal: AbortSignal.timeout(opts.waitTimeoutMs ?? 600_000) }
              )
              .then((r) => {
                if (
                  !("processId" in r) ||
                  !Number.isSafeInteger(r.processId) ||
                  r.processId <= 0
                )
                  throw failure(
                    "Boat detached command returned no valid process id"
                  );
                return String(r.processId);
              });
        // Public spawn must reject on cancellation while the native response
        // remains readable for terminating a process that starts later.
        let rejectPid: (error: unknown) => void = () => undefined;
        const pid = new Promise<string>((resolve, reject) => {
          rejectPid = reject;
          void nativePid.then(resolve, reject);
        });
        let exited = false;
        const kill = async (signal?: string) => {
          if (
            signal &&
            signal !== "KILL" &&
            signal !== "SIGKILL" &&
            signal !== "TERM" &&
            signal !== "SIGTERM"
          )
            throw bad(
              "Boat stopCommand supports process-tree termination only, without custom signals"
            );
          if (exited) return;
          const processId = Number(await nativePid);
          await deadline(undefined, (signal) =>
            api.stopCommand({ sandboxId: id, processId }, { signal })
          );
        };
        let terminal = false;
        const cleanup = () => {
          clearTimeout(timer);
          o.signal?.removeEventListener("abort", abort);
          controller.abort();
        };
        const fail = (error: unknown) => {
          if (terminal) return;
          terminal = true;
          rejectPid(error);
          q.fail(error);
          cleanup();
          // oxlint-disable-next-line promise/no-promise-in-callback -- cancellation reports immediately; owned-process cleanup runs independently
          if (!existingPid) void kill().catch(() => undefined);
        };
        const abort = () => {
          fail(
            new SandboxError("Timeout", "Boat command aborted", {
              provider: "boat",
              aborted: true,
            })
          );
        };
        const timer =
          o.timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                fail(
                  new SandboxError("Timeout", "Boat command timed out", {
                    provider: "boat",
                  })
                );
              }, o.timeoutMs);
        o.signal?.addEventListener("abort", abort, { once: true });
        if (o.signal?.aborted) abort();
        void (async () => {
          try {
            const processId = Number(await nativePid);
            controller.signal.throwIfAborted();
            const m = await load();
            for await (const frame of m.followCommand(api, id, processId, {
              signal: controller.signal,
            })) {
              controller.signal.throwIfAborted();
              if (frame.type === "stdout" || frame.type === "stderr")
                q.push({ type: frame.type, data: frame.data ?? "" });
              else if (frame.type === "exit") {
                if (frame.timedOut)
                  throw new SandboxError("Timeout", "Boat command timed out", {
                    provider: "boat",
                  });
                if (typeof frame.exitCode !== "number")
                  throw failure("Boat command ended without an exit code");
                q.push({ type: "exit", exitCode: frame.exitCode });
                exited = true;
              } else if (frame.type === "error")
                throw failure(
                  frame.message ?? frame.error ?? "Boat command stream error"
                );
            }
            if (!exited)
              throw failure("Boat command stream ended without exit");
            if (!terminal) {
              terminal = true;
              q.close();
            }
          } catch (e) {
            fail(mapBoatError(e) ?? e);
          } finally {
            cleanup();
          }
        })();
        pid.catch(() => undefined);
        return { pid, kill, [Symbol.asyncIterator]: () => q.iterator() };
      };
      const stop = (ctx: CallContext) =>
        deadline(ctx.signal, async (signal) => {
          await api.stop({ sandboxId: id }, { signal });
          await wait(
            (pollSignal) => api.get({ sandboxId: id }, { signal: pollSignal }),
            (r) =>
              r.sandbox.state === "archived" || r.sandbox.state === "cancelled",
            signal
          );
        });
      const download = async (
        path: string,
        ctx: CallContext
      ): Promise<Response> => {
        const down = await api.createDownloadUrl(
          { sandboxId: id, fileUrlRequest: { path } },
          { signal: ctx.signal }
        );
        const response = await ctx.fetch(down.url, {
          method: down.method,
          signal: ctx.signal,
        });
        if (!response.ok)
          throw mapBoatError(
            Object.assign(new Error("Boat download failed"), { response })
          );
        return response;
      };
      const writeFile = async (
        path: string,
        data: Uint8Array,
        ctx: CallContext
      ): Promise<void> => {
        const up = await api.createUploadUrl(
          { sandboxId: id, fileUrlRequest: { path } },
          { signal: ctx.signal }
        );
        const response = await ctx.fetch(up.url, {
          method: up.method,
          body: new Blob([new Uint8Array(data)]),
          signal: ctx.signal,
        });
        if (!response.ok)
          throw mapBoatError(
            Object.assign(new Error("Boat upload failed"), { response })
          );
      };
      return {
        id,
        name: sandbox.name,
        raw: { api, sandboxId: id },
        getInfo: async () => info((await api.get({ sandboxId: id })).sandbox),
        destroy: (ctx) => deleteVm(api, id, ctx.signal),
        exec: (cmd, o) => start(cmd, o),
        async connectProcess(processId) {
          if (!/^\d+$/.test(processId) || Number(processId) <= 0)
            throw bad("Invalid Boat process id");
          return { ...start("", {}, processId), id: processId };
        },
        async spawn(cmd, o) {
          const exec = start(cmd, o);
          return { ...exec, id: await exec.pid };
        },
        async killProcess(processId, signal) {
          if (
            signal &&
            !["KILL", "SIGKILL", "TERM", "SIGTERM"].includes(signal)
          )
            throw bad("Boat stopCommand does not accept custom signals");
          const pid = Number(processId);
          if (!Number.isSafeInteger(pid) || pid <= 0)
            throw bad("Invalid Boat process id");
          await api.stopCommand({ sandboxId: id, processId: pid });
        },
        async listProcesses() {
          return (await api.processes({ sandboxId: id })).processes.map(
            (p) => ({
              id: String(p.pid),
              cmd: p.command,
            })
          );
        },
        readFile: async (path, ctx) =>
          new Uint8Array(await (await download(path, ctx)).arrayBuffer()),
        download: async (path, ctx) => {
          const response = await download(path, ctx);
          if (!response.body) throw failure("Boat download returned no body");
          return response.body;
        },
        writeFile,
        upload: async (path, body, ctx) =>
          writeFile(path, await bytes(body), ctx),
        async listDir(path) {
          const r = await api.listFiles({ sandboxId: id, path });
          if (r.truncated)
            throw failure("Boat directory listing was truncated");
          return r.files.map((f) => ({
            name: f.name,
            path: f.path,
            type: f.isSymlink ? "symlink" : f.isDir ? "dir" : "file",
          }));
        },
        async stat(path) {
          const f = await api.getFileInfo({ sandboxId: id, path });
          return {
            path: f.path,
            size: f.size,
            mtime: f.modifiedAt,
            type: f.isSymlink ? "symlink" : f.isDir ? "dir" : "file",
          };
        },
        async rename(source, destination) {
          await api.moveFile({
            sandboxId: id,
            fileMoveRequest: { source, destination },
          });
        },
        async remove(path, recursive) {
          try {
            await api.deleteFile({ sandboxId: id, path, recursive });
          } catch (e) {
            if (mapBoatError(e)?.code !== "NotFound") throw e;
          }
        },
        // mkdir is left to the core's shell fallback: the API does not expose recursive semantics.
        async exposePort(port, o) {
          const privatePort = o.private ?? visibility !== "public";
          const r = await api.hostPort({
            sandboxId: id,
            hostPortRequest: { port, _public: !privatePort },
          });
          if (!r.url) throw failure("Boat hostPort returned no URL");
          return boatPreview(r.url, port, privatePort);
        },
        async proxyFetch(port, path, init, ctx) {
          const hosted = await api.hostPort({
            sandboxId: id,
            hostPortRequest: { port, _public: false },
          });
          if (!hosted.url) throw failure("Boat hostPort returned no URL");
          const preview = boatPreview(hosted.url, port, true);
          const url = new URL(path ?? "/", preview.url);
          if (url.origin !== new URL(preview.url).origin)
            throw bad("Boat ports.fetch path must stay on the preview origin");
          if (preview.auth?.type !== "query")
            throw failure("Boat private preview returned no query auth");
          const headers = new Headers(init?.headers);
          // _token redirects to set a cookie and would lose a server-side write.
          // Authenticate the initial request directly, as Boat's hosting docs specify.
          headers.set("Cookie", `_port_auth=${preview.auth.token}`);
          if (headers.has("Origin")) headers.set("Origin", url.origin);
          return ctx.fetch(url, {
            ...init,
            headers,
            signal: init?.signal ?? ctx.signal,
          });
        },
        async unexposePort(port) {
          if (!Number.isInteger(port) || port < 1 || port > 65_535)
            throw bad("Invalid Boat port");
          const result = await api.command({
            sandboxId: id,
            commandRequest: {
              command: `host hide ${port}`,
              timeoutSeconds: 30,
            },
          });
          if (!("exitCode" in result) || result.exitCode !== 0)
            throw failure("Boat host hide failed");
        },
        async setEgressPolicy(policy, ctx) {
          const requested = boatNetwork(policy);
          const matches = (network: SandboxNetwork) =>
            network.mode === requested.mode &&
            (requested.mode !== "allow" ||
              (network.allow.length === new Set(requested.allow).size &&
                network.allow.every((entry) =>
                  requested.allow?.includes(entry)
                )));
          const enforced = (network: SandboxNetwork) =>
            matches(network) &&
            (network.status === "enforced" ||
              (requested.mode === "open" && network.status === "none"));
          await deadline(ctx.signal, async (signal) => {
            const response = await api.setNetworkPolicy(
              { sandboxId: id, networkPolicyRequest: requested },
              { signal }
            );
            if (enforced(response.network)) return;
            if (
              matches(response.network) &&
              response.network.status === "pending"
            ) {
              const state =
                response.sandbox?.state ??
                (await api.get({ sandboxId: id }, { signal })).sandbox.state;
              if (state === "archived") return;
            }
            await wait(
              (pollSignal) =>
                api.getNetworkPolicy({ sandboxId: id }, { signal: pollSignal }),
              (r) => enforced(r.network),
              signal
            );
          });
        },
        async setTimeout(ms) {
          await api.update({
            sandboxId: id,
            updateSandboxRequest: { ttlSeconds: ttl(ms) },
          });
        },
        stop,
        pause: stop,
        async resume() {
          await api.resume({ sandboxId: id });
          await ready(api, id);
        },
        async snapshot(o, ctx) {
          if (o.mode === "memory")
            throw bad("Boat snapshots contain disk only");
          return snapshotRef(
            await save(
              api,
              id,
              o.name ?? `sbox-${crypto.randomUUID()}`,
              ctx.signal
            )
          );
        },
        async listSnapshots() {
          return (await api.listSavedSnapshots()).snapshots
            .filter((s) => s.sourceSandboxId === id && s.status === "ready")
            .map(snapshotRef);
        },
        async deleteSnapshot(name) {
          await api.deleteSavedSnapshot({ name });
        },
        async fork(count, ctx) {
          if (!Number.isSafeInteger(count) || count <= 0)
            throw bad("Boat fork count must be a positive finite integer");
          // A native fork uses a stale background snapshot. Save fresh disk first.
          const snapshotName = `sbox-fork-${crypto.randomUUID()}`;
          const children: DriverHandle<BoatRaw>[] = [];
          let removed = false;
          try {
            const snap = await save(api, id, snapshotName, ctx.signal);
            const source = (await api.get({ sandboxId: id })).sandbox;
            const policy = (
              await api.getNetworkPolicy(
                { sandboxId: id, include: ["inboundAllow"] },
                { signal: ctx.signal }
              )
            ).network;
            if (policy.inbound === "boat-only" && !policy.inboundAllow)
              throw failure(
                "Boat did not return inbound allow rules; refusing to relax fork access"
              );
            for (let i = 0; i < count; i++) {
              const r = await createOwned(
                api,
                {
                  from: snap.name,
                  labels: source.labels,
                  type: source.type,
                  ttlSeconds: source.ttlSeconds,
                  noEnv: opts.noEnv ?? true,
                  ...(knownEnv ? { env: knownEnv } : {}),
                  ...(source.environment
                    ? { environment: source.environment }
                    : {}),
                  network: {
                    mode: policy.mode,
                    allow: policy.allow,
                    inbound: policy.inbound,
                    inboundAllow: policy.inboundAllow,
                  },
                },
                ctx.signal
              );
              children.push(makeHandle(api, r.sandbox, visibility, knownEnv));
              await ready(api, r.sandbox.id, ctx.signal);
            }
            await deadline(ctx.signal, (signal) =>
              api.deleteSavedSnapshot({ name: snapshotName }, { signal })
            );
            removed = true;
            return children;
          } catch (e) {
            await Promise.allSettled(
              children.map((c) => c.destroy({ ...ctx, signal: undefined }))
            );
            throw e;
          } finally {
            if (!removed)
              await deadline(undefined, (signal) =>
                api.deleteSavedSnapshot({ name: snapshotName }, { signal })
              ).catch(() => undefined);
          }
        },
        async createSsh() {
          const { generateKeyPairSync } = await import("node:crypto");
          const { publicKey, privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 3072,
          });
          const jwk = publicKey.export({ format: "jwk" });
          if (!jwk.e || !jwk.n) throw failure("Could not generate SSH key");
          const field = (data: Uint8Array) => {
            const len = Buffer.alloc(4);
            len.writeUInt32BE(data.length);
            return Buffer.concat([len, data]);
          };
          const mpint = (value: string) => {
            const b = Buffer.from(value, "base64url");
            return field(
              b[0]! >= 128 ? Buffer.concat([Buffer.from([0]), b]) : b
            );
          };
          const key = `ssh-rsa ${Buffer.concat([field(Buffer.from("ssh-rsa")), mpint(jwk.e), mpint(jwk.n)]).toString("base64")}`;
          const r = await api.sshKey({ sandboxId: id, sshKeyRequest: { key } });
          const endpoint = r.sshEndpoint
            ? new URL(`ssh://${r.sshEndpoint}`)
            : undefined;
          const host = endpoint?.hostname ?? r.machineIp;
          if (!host) throw failure("Boat returned no SSH endpoint");
          return {
            host,
            port: Number(endpoint?.port || 22),
            user: r.sshUser ?? "user",
            privateKey: privateKey
              .export({ format: "pem", type: "pkcs1" })
              .toString(),
            ...(r.hostKey ? { hostKey: r.hostKey } : {}),
          };
        },
      };
    };
    const templates: DriverTemplates = {
      async build(spec, bopts, ctx) {
        if (!("snapshot" in spec.source) || !spec.source.snapshot)
          throw bad("Boat templates accept a saved snapshot name only");
        if (spec.workdir || spec.user || spec.startCmd || spec.readyCmd)
          throw bad(
            "Boat snapshot templates do not accept workdir, user, startCmd or readyCmd"
          );
        if ((opts.noEnv ?? true) && Object.keys(spec.env ?? {}).length)
          throw bad(
            "Boat noEnv restores strip template env; pass env to create() instead"
          );
        const config = boatCreateSpec(
          {
            fromSnapshot: spec.source.snapshot,
            resources: spec.resources,
            env: spec.env,
          },
          opts
        );
        const api = await apiFor(ctx);
        bopts.onEvent({ type: "status", status: "building" });
        const r = await createOwned(api, config, bopts.signal);
        try {
          await ready(api, r.sandbox.id, bopts.signal);
          const s = await save(
            api,
            r.sandbox.id,
            boatTemplateName(spec.cacheKey),
            bopts.signal
          );
          return templateRef(s);
        } finally {
          await deleteVm(api, r.sandbox.id);
        }
      },
      async lookup(idOrKey, ctx) {
        const api = await apiFor(ctx);
        try {
          const s = (
            await api.getSavedSnapshot({
              name: /^[a-f0-9]{64}$/.test(idOrKey)
                ? boatTemplateName(idOrKey)
                : idOrKey,
            })
          ).snapshot;
          return s.status === "ready" ? templateRef(s) : undefined;
        } catch (e) {
          if (mapBoatError(e)?.code === "NotFound") return undefined;
          throw e;
        }
      },
      async *list(ctx) {
        const api = await apiFor(ctx);
        for (const s of (await api.listSavedSnapshots()).snapshots)
          if (s.status === "ready") yield templateRef(s);
      },
      async delete(name, ctx) {
        await (await apiFor(ctx)).deleteSavedSnapshot({ name });
      },
    };
    return {
      name: "boat",
      capabilities: BOAT_CAPS,
      flags: {
        exitCodeNative: true,
        perCommandEnvCwd: false,
        preservesDiskOnStop: true,
        preservesMemoryOnPause: false,
        previewBrowserAuth: true,
        previewModel: "subdomain",
        resumeChangesId: false,
        templateSources: ["snapshot"],
        // Native Idempotency-Key header: Boat binds one VM to a key and body
        // for 24 hours and answers a racing retry with 409 in-progress.
        idempotency: "exact",
        limits: {
          maxLabelKeyLength: 63,
          maxLabels: 20,
          // Boat counts UTF-8 bytes; boatCreateSpec enforces the byte limit.
          maxLabelValueLength: 256,
          // ttlSeconds is whole seconds, rounded up.
          maxAgeStepMs: 1000,
        },
        // Boat's machine types; resources snap to the smallest fitting one.
        sizes: {
          large: boatSize(2),
          medium: boatSize(1),
          small: boatSize(0),
          xlarge: boatSize(3),
        },
        specSupport: {
          diskMB: "approximate",
          gpu: "rejected",
          // Boat has wall-clock auto-stop only.
          idleTimeoutMs: "rejected",
          maxAgeMs: "approximate",
          memoryMB: "approximate",
          shmMB: "rejected",
          vcpus: "approximate",
        },
      },
      mapError: mapBoatError,
      templates,
      async create(spec, ctx) {
        const config = boatCreateSpec(spec, opts);
        const api = await apiFor(ctx);
        const r = await api.create(
          { createSandboxRequest: config, idempotencyKey: ctx.idempotencyKey },
          { signal: ctx.signal }
        );
        try {
          await ready(api, r.sandbox.id, ctx.signal);
        } catch (error) {
          const deleted = await deleteVm(api, r.sandbox.id).then(
            () => true,
            () => false
          );
          const mapped = mapBoatError(error);
          // Boat replays this key's (now deleted) VM for 24 hours, so a core
          // retry with the same key could only fail again and mask this error.
          if (deleted && mapped?.retryable)
            throw new SandboxError(
              mapped.code,
              mapped.message.replace(/^\[sbox\](?: \[boat\])? /, ""),
              {
                aborted: mapped.aborted,
                cause: error,
                provider: "boat",
                retryable: false,
                ...(mapped.status === undefined
                  ? {}
                  : { status: mapped.status }),
              }
            );
          throw error;
        }
        return makeHandle(api, r.sandbox, spec.previewVisibility, config.env);
      },
      async connect(id, ctx) {
        const api = await apiFor(ctx);
        return makeHandle(
          api,
          (await api.get({ sandboxId: id }, { signal: ctx.signal })).sandbox
        );
      },
      async *list(filter, ctx) {
        if (filter?.limit !== undefined && filter.limit <= 0) return;
        const api = await apiFor(ctx);
        let cursor: string | undefined;
        let n = 0;
        const seen = new Set<string>();
        do {
          const page = await api.sandboxes(
            {
              limit: 100,
              cursor,
              ...(filter?.metadata
                ? {
                    label: Object.entries(filter.metadata).map(
                      ([k, v]) => `${k}=${v}`
                    ),
                  }
                : {}),
            },
            { signal: ctx.signal }
          );
          for (const s of page.sandboxes) {
            const v = info(s);
            if (filter?.state && filter.state !== v.state) continue;
            if (
              filter?.metadata &&
              !Object.entries(filter.metadata).every(
                ([k, val]) => v.metadata[k] === val
              )
            )
              continue;
            yield v;
            if (filter?.limit !== undefined && ++n >= filter.limit) return;
          }
          if (!page.pageInfo?.hasMore) return;
          const next = page.pageInfo.nextCursor;
          if (!next || seen.has(next))
            throw failure("Boat pagination did not advance");
          seen.add(next);
          cursor = next;
        } while (cursor);
      },
      async verify(ctx) {
        await (
          await apiFor(ctx)
        ).sandboxes({ limit: 1 }, { signal: ctx.signal });
        return undefined;
      },
    };
  }
);
