/** Baseten Sandboxes, using the experimental, pinned @basetenlabs/sandbox SDK. */
import type {
  Sandbox as BasetenSandbox,
  SandboxClient,
  SandboxClientOptions,
  SandboxCreateRequest,
  SandboxInfo as NativeInfo,
  SandboxPreviewInfo,
  SandboxProcessInfo,
  VolumeInfo as NativeVolume,
  ImageInfo,
} from "@basetenlabs/sandbox";

import {
  assertSecureBaseUrl,
  AsyncQueue,
  defaultFlags,
  defineProvider,
  loadTemplateContext,
  SandboxError,
} from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverHandle,
  DriverProcess,
  DriverTemplates,
  DriverVolumes,
  ExecOptions,
  OutputEvent,
  Preview,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  TemplateRef,
  VolumeInfo,
} from "../adapter/index.js";

type Mod = typeof import("@basetenlabs/sandbox");
export type BasetenRaw = BasetenSandbox;
export interface BasetenOptions {
  /** Baseten API key. Required (the SDK has no env fallback). */
  apiKey?: string;
  teamId?: string;
  image?: string;
  region?: string;
  /** Explicit management API URL override. */
  baseUrl?: string;
  /**
   * Escape hatch: allow a cleartext `http://` base URL outside loopback.
   * Code-only (there is deliberately no env var for it); prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
  /** Default 1 hour. */
  previewTokenTtlMs?: number;
  /** SDK transport/retry options. A CallContext fetch still takes priority. */
  nodeUndici?: SandboxClientOptions["nodeUndici"];
  retries?: SandboxClientOptions["retries"];
}
export const BASETEN_CAPS = {
  background: "native",
  codeInterpreter: "unsupported",
  egressControl: "unsupported",
  exposePort: "native",
  filesUpload: "native",
  filesWatch: "native",
  fork: "unsupported",
  gpu: "unsupported",
  killProcess: "native",
  list: "native",
  metrics: "native",
  pause: "unsupported",
  privatePreview: "native",
  proxiedFetch: "unsupported",
  pty: "unsupported",
  region: "native",
  secretsVault: "unsupported",
  setTimeout: "native",
  snapshot: "unsupported",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "unsupported",
  streaming: "native",
  templateBuild: "native",
  volumes: "native",
} as const satisfies CapabilityMap;
export type BasetenCaps = typeof BASETEN_CAPS;
const PROVIDER = "baseten";
const FLAGS = defaultFlags({
  exitCodeNative: true,
  perCommandEnvCwd: true,
  // Browser navigation is documented; private browser WebSocket handshakes are unverified.
  previewBrowserAuth: false,
  preservesMemoryOnPause: true,
  previewModel: "subdomain",
  templateSources: ["dockerfile", "image"],
  // Sandbox names are unique per team. create() always sends a name: the
  // caller's, or one hashed from the key (with native createIfNotExists). A
  // retry of a lost response reuses that sandbox (or gets a 409 that create()
  // resolves through the key label), so a retry never makes a twin.
  idempotency: "exact",
  // No `limits`: the pinned SDK documents no port, label or timeout limits
  // beyond the one-volume cap that create() enforces itself.
  specSupport: {
    // Disk, shm and GPU have no create field in SDK 0.5.0; create() throws.
    diskMB: "rejected",
    gpu: "rejected",
    shmMB: "rejected",
    // CPU is tied to memory: only the documented vcpus/memory pairs are
    // accepted, and vcpus is applied by picking that memory size.
    vcpus: "approximate",
  },
  // Documented memory/CPU sizes (see MEMORY_CPU). The default ladder carries a
  // diskMB, which create() rejects, and an 8 vCPU / 16 GB pair Baseten does not
  // offer, so presets must map onto real tiers.
  sizes: {
    large: { memoryMB: 8192, vcpus: 4 },
    medium: { memoryMB: 4096, vcpus: 2 },
    small: { memoryMB: 2048, vcpus: 1 },
    xlarge: { memoryMB: 32_768, vcpus: 8 },
  },
});
function invalid(message: string): never {
  throw new SandboxError("Validation", message, { provider: PROVIDER });
}
export function mapBasetenState(status: string): SandboxState {
  switch (status) {
    case "DEPLOYING":
    case "BUILDING":
    case "BUILT":
    case "UPLOADING":
    case "UNARCHIVING":
      return "creating";
    case "DEPLOYED":
      return "running";
    case "DEACTIVATING":
    case "ARCHIVING":
      return "suspending";
    case "DEACTIVATED":
      return "stopped";
    case "ARCHIVED":
      return "archived";
    case "DELETING":
    case "TERMINATED":
      return "destroyed";
    case "FAILED":
      return "error";
    default:
      return "unknown";
  }
}
export function mapBasetenError(error: unknown): SandboxError | undefined {
  if (error instanceof SandboxError) return error;
  if (!error || typeof error !== "object") return undefined;
  const status =
    "status" in error && typeof error.status === "number"
      ? error.status
      : "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;
  const message =
    error instanceof Error
      ? error.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : String(error);
  const name = error instanceof Error ? error.name : "";
  const init = { cause: error, provider: PROVIDER, status };
  if (status === 401 || status === 403)
    return new SandboxError("Unauthorized", message, init);
  if (status === 404 || /no such file/i.test(message))
    return new SandboxError("NotFound", message, init);
  if (status === 409) return new SandboxError("Conflict", message, init);
  if (
    status === 429 ||
    /quota|rate.?limit|maximum memory .*account/i.test(message)
  )
    return new SandboxError("QuotaExceeded", message, {
      ...init,
      retryable: true,
    });
  if (
    status === 408 ||
    status === 504 ||
    /Timeout|AbortError/.test(name) ||
    /timed? ?out/i.test(message) ||
    ("timedOut" in error && error.timedOut === true)
  )
    return new SandboxError("Timeout", message, init);
  if (status === 400 || status === 422)
    return new SandboxError("Validation", message, init);
  return new SandboxError("Provider", message, {
    ...init,
    retryable: status !== undefined && status >= 500,
  });
}
function notFound(error: unknown): boolean {
  return mapBasetenError(error)?.code === "NotFound";
}
function info(raw: NativeInfo): SandboxInfo {
  return {
    id: raw.name,
    name: raw.name,
    metadata: raw.labels,
    createdAt: raw.createdAt,
    provider: PROVIDER,
    state: mapBasetenState(raw.status),
    raw,
  };
}
const MEMORY_CPU = [
  [2048, 1],
  [4096, 2],
  [8192, 4],
  [16_384, 6],
  [32_768, 8],
  [65_536, 16],
  [131_072, 32],
] as const;
function cpuForMemory(memory: number): number | undefined {
  // Use only the documented size table; do not infer the unpublished intermediate allocations.
  return MEMORY_CPU.find(([size]) => size === memory)?.[1];
}
function duration(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0)
    invalid("Expiration durations must be positive finite milliseconds");
  return ms;
}
export async function basetenName(key: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key)
  );
  return `sbox-${Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0")
  )
    .join("")
    .slice(0, 40)}`;
}
/** Translate supported options, rejecting requested semantics the pinned SDK cannot provide. */
export function basetenCreateRequest(
  spec: ResolvedSandboxSpec,
  opts: BasetenOptions
): SandboxCreateRequest {
  if (spec.fromSnapshot)
    invalid("Baseten's pinned SDK has no snapshot restore API");
  if (spec.templateRef && spec.templateRef.provider !== PROVIDER)
    invalid("Template belongs to another provider");
  const r = spec.resources;
  if (
    r?.diskMB !== undefined ||
    r?.shmMB !== undefined ||
    r?.gpu !== undefined ||
    r?.gpuCount !== undefined
  )
    invalid("Baseten has no disk, shm or GPU resource setting in this SDK");
  let memory = r?.memoryMB;
  if (r?.vcpus !== undefined) {
    const entry = MEMORY_CPU.find(([, cpu]) => cpu === r.vcpus);
    if (!entry)
      invalid(
        "vcpus must match a documented Baseten memory size: 1, 2, 4, 6, 8, 16 or 32"
      );
    memory ??= entry[0];
    if (cpuForMemory(memory) !== r.vcpus)
      invalid(
        "vcpus and memoryMB must match Baseten's documented size table; custom CPU is absent from SDK 0.5.0"
      );
  }
  if (
    memory !== undefined &&
    (!Number.isInteger(memory) || memory < 1024 || memory > 262_144)
  )
    invalid("memoryMB must be an integer between 1024 and 262144");
  const lc = spec.lifecycle;
  const onIdle = lc?.onIdle ?? spec.onIdle;
  if (onIdle === "pause" || onIdle === "stop")
    invalid(
      "Baseten expiration policies only delete; standby timing cannot be configured"
    );
  if (lc?.autoResume === false)
    invalid(
      "Baseten automatically resumes standby sandboxes; autoResume:false is unavailable"
    );
  const policies: NonNullable<
    SandboxCreateRequest["lifecycle"]
  >["expirationPolicies"] = [];
  const maxAge = lc?.maxAgeMs ?? spec.ttlMs;
  if (maxAge !== undefined)
    policies.push({
      type: "TTL_MAX_AGE",
      afterMs: duration(maxAge),
      action: "DELETE",
    });
  if (lc?.idleTimeoutMs !== undefined)
    policies.push({
      type: "TTL_IDLE",
      afterMs: duration(lc.idleTimeoutMs),
      action: "DELETE",
    });
  if (
    onIdle === "destroy" &&
    lc?.idleTimeoutMs === undefined &&
    maxAge === undefined
  )
    invalid("onIdle:destroy requires an expiration duration");
  const net = spec.network;
  // The HTTP proxy is bypassable, including for private IPs. It cannot enforce the core egress policy.
  if (
    net &&
    (net.mode !== "allow-all" ||
      net.domains?.length ||
      net.cidrs?.length ||
      net.deny ||
      net.inject?.length)
  )
    invalid(
      "Baseten's HTTP proxy cannot enforce sbox egress policy; use raw SDK network configuration explicitly"
    );
  if ((spec.volumes?.length ?? 0) > 1)
    invalid("Baseten supports at most one mounted volume");
  const envs: NonNullable<SandboxCreateRequest["envs"]> = Object.fromEntries(
    Object.entries(spec.env ?? {}).map(([k, value]) => [
      k,
      { value, secret: false },
    ])
  );
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress" || secret.value === undefined)
      invalid(
        "Baseten accepts inline env secrets only; named vault and egress secrets are unavailable"
      );
    envs[secret.envVar ?? secret.name] = { value: secret.value, secret: true };
  }
  return {
    name: spec.name,
    image: spec.template ?? spec.templateRef?.id ?? opts.image,
    memory,
    region: spec.region ?? opts.region,
    envs,
    labels: { ...spec.metadata },
    lifecycle: policies.length ? { expirationPolicies: policies } : undefined,
    ports: spec.ports?.map((target) => ({ target, protocol: "HTTP" })),
    volumes: spec.volumes?.map((v) => ({
      name: v.id,
      mountPath: v.mountPath,
      readOnly: v.readOnly,
    })),
  };
}
function exitCode(p: SandboxProcessInfo): number {
  // Preserve non-zero native codes; SDK reports zero on some forceful terminations.
  if (p.exitCode !== 0) return p.exitCode;
  if (p.status === "killed") return 137;
  if (p.status === "stopped") return 143;
  if (p.status === "failed") return 1;
  return 0;
}
function callOptions(ctx: CallContext): { signal?: AbortSignal } {
  return { signal: ctx.signal };
}
async function bytes(
  body: import("../adapter/index.js").FileBody
): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  return new Uint8Array(await new Response(body).arrayBuffer());
}
function volumeInfo(raw: NativeVolume): VolumeInfo {
  let sizeMB: number | undefined;
  if (typeof raw.size === "number") sizeMB = raw.size;
  else {
    const m = /^(\d+(?:\.\d+)?)(Mi|Gi|Ti|M|G)?$/.exec(raw.size);
    if (m)
      sizeMB =
        Number(m[1]) *
        ({ Mi: 1, Gi: 1024, Ti: 1_048_576, M: 1, G: 1000 }[m[2] ?? "M"] ?? 1);
  }
  return {
    id: raw.name,
    name: raw.name,
    region: raw.region,
    sizeMB,
    createdAt: raw.createdAt,
    raw,
  };
}
// Image records have no caller labels. Encode the cache key in the repository name.
function imageName(name: string, key: string): string {
  return `${name.slice(0, 8)}-${key.slice(0, 40)}`;
}
function imageRef(raw: ImageInfo, cacheKey?: string): TemplateRef {
  return {
    id: `${raw.name}:latest`,
    name: raw.name,
    cacheKey,
    createdAt: raw.createdAt,
    provider: PROVIDER,
    raw,
  };
}

export const baseten = defineProvider<BasetenCaps, BasetenRaw, BasetenOptions>(
  (opts = {}) => {
    assertSecureBaseUrl(opts.baseUrl, {
      allow: opts.allowInsecureBaseUrl,
      option: "baseUrl",
      provider: PROVIDER,
    });
    const apiKey = opts.apiKey;
    if (!apiKey) {
      throw new SandboxError(
        "Unauthorized",
        "baseten({ apiKey }) is required (BASETEN_API_KEY)",
        { provider: PROVIDER }
      );
    }
    let mod: Promise<Mod> | undefined;
    const clients = new WeakMap<typeof fetch, Promise<SandboxClient>>();
    const client = (ctx: CallContext): Promise<SandboxClient> => {
      let existing = clients.get(ctx.fetch);
      if (!existing) {
        mod ??= import("@basetenlabs/sandbox");
        existing = mod.then(
          (m) =>
            new m.SandboxClient({
              apiKey,
              teamId: opts.teamId,
              baseUrlOverride: opts.baseUrl,
              fetch: ctx.fetch,
              nodeUndici: opts.nodeUndici,
              retries: opts.retries,
            })
        );
        clients.set(ctx.fetch, existing);
      }
      return existing;
    };
    function handle(
      c: SandboxClient,
      sb: BasetenSandbox
    ): DriverHandle<BasetenRaw> {
      const name = sb.name;
      const start = (
        command: string,
        eopts: ExecOptions,
        ctx: CallContext
      ): DriverProcess => {
        if (eopts.user !== undefined)
          invalid("Baseten process API does not accept a per-command user");
        const id = `sbox-${crypto.randomUUID()}`;
        const q = new AsyncQueue<OutputEvent>();
        let resolveReady!: (id: string) => void;
        let rejectReady!: (error: unknown) => void;
        let finished = false;
        const pid = new Promise<string>((resolve, reject) => {
          resolveReady = resolve;
          rejectReady = reject;
        });
        // ExecHandle callers need not consume pid; keep a failed start from causing an unhandled rejection.
        void pid.catch(() => undefined);
        const signal = ctx.signal ?? eopts.signal;
        const kill = async (sig?: string) => {
          if (
            sig &&
            sig !== "SIGKILL" &&
            sig !== "SIGTERM" &&
            sig !== "KILL" &&
            sig !== "TERM"
          )
            invalid("Baseten only supports SIGTERM and SIGKILL");
          await pid;
          await (sig === "SIGTERM" || sig === "TERM"
            ? sb.process.stop({ identifier: id })
            : sb.process.kill({ identifier: id }));
        };
        const abort = () => {
          void kill().catch(() => undefined);
        };
        signal?.addEventListener("abort", abort, { once: true });
        void (async () => {
          try {
            for await (const event of sb.process.execStream({
              command,
              name: id,
              workingDir: eopts.cwd,
              env: eopts.env,
              timeoutMs: eopts.timeoutMs,
              stdin: true,
              callOptions: { signal },
            })) {
              resolveReady(id);
              if (event.type === "output")
                q.push({ type: event.stream, data: event.text });
              else q.push({ type: "exit", exitCode: exitCode(event.process) });
            }
            q.close();
          } catch (error) {
            rejectReady(error);
            q.fail(error);
          } finally {
            finished = true;
            signal?.removeEventListener("abort", abort);
          }
        })();
        // execStream yields output/exit, not a started event. Resolve pid for silent running commands by name.
        void (async () => {
          try {
            // Stream completion updates this flag from the other async task.
            // oxlint-disable-next-line eslint/no-unmodified-loop-condition
            while (!finished) {
              try {
                await sb.process.get({
                  identifier: id,
                  callOptions: { signal },
                });
                resolveReady(id);
                return;
              } catch (error) {
                if (!notFound(error)) throw error;
              }
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          } catch (error) {
            rejectReady(error);
          }
        })();
        return {
          id,
          pid,
          kill,
          [Symbol.asyncIterator]: () => q.iterator(),
          async writeStdin(data) {
            await pid;
            await sb.process.writeStdin({
              identifier: id,
              data,
              callOptions: { signal },
            });
          },
          async closeStdin() {
            await pid;
            await sb.process.closeStdin({
              identifier: id,
              callOptions: { signal },
            });
          },
        };
      };
      const preview = async (
        p: SandboxPreviewInfo,
        ctx: CallContext
      ): Promise<Preview> => {
        if (p.public)
          return {
            url: p.url,
            port: p.port,
            auth: { type: "public" },
            expiresAt: p.expiresAt,
          };
        const token = await sb.previews.createToken({
          previewName: p.name,
          expiresAt: new Date(
            Date.now() + (opts.previewTokenTtlMs ?? 3_600_000)
          ),
          createIfNotExists: true,
          callOptions: callOptions(ctx),
        });
        return {
          url: p.url,
          port: p.port,
          auth: { type: "query", param: "preview_token", token: token.token },
          expiresAt: new Date(
            Math.min(
              token.expiresAt.getTime(),
              p.expiresAt?.getTime() ?? Infinity
            )
          ),
        };
      };
      return {
        id: name,
        name,
        raw: sb,
        async getInfo(ctx) {
          return info(await c.getInfo({ name, callOptions: callOptions(ctx) }));
        },
        async destroy(ctx) {
          await c.delete({ name, callOptions: callOptions(ctx) });
        },
        async setTimeout(ttlMs, ctx) {
          const current = await c.getInfo({
            name,
            callOptions: callOptions(ctx),
          });
          await c.update({
            name,
            lifecycle: {
              expirationPolicies: [
                ...(current.lifecycle?.expirationPolicies ?? []).filter(
                  (p) => p.type === "TTL_IDLE"
                ),
                {
                  type: "DATE",
                  at: new Date(Date.now() + duration(ttlMs)),
                  action: "DELETE",
                },
              ],
            },
            callOptions: callOptions(ctx),
          });
        },
        exec: start,
        async spawn(cmd, eopts, ctx) {
          const p = start(cmd, eopts, ctx);
          await p.pid;
          return p;
        },
        async killProcess(identifier, sig, ctx) {
          if (sig && !["SIGTERM", "SIGKILL", "TERM", "KILL"].includes(sig))
            invalid("Baseten only supports SIGTERM and SIGKILL");
          await (sig === "SIGTERM" || sig === "TERM"
            ? sb.process.stop({ identifier, callOptions: callOptions(ctx) })
            : sb.process.kill({ identifier, callOptions: callOptions(ctx) }));
        },
        async listProcesses(ctx) {
          return (await sb.process.list({ callOptions: callOptions(ctx) }))
            .filter((p) => p.status === "running")
            .map((p) => ({
              id: p.name || p.pid,
              cmd: p.command,
              startedAt: p.startedAt,
            }));
        },
        async readFile(path, ctx) {
          return sb.fs.readBytes({ path, callOptions: callOptions(ctx) });
        },
        async writeFile(path, content, ctx) {
          await sb.fs.writeBytes({
            path,
            content,
            callOptions: callOptions(ctx),
          });
        },
        async upload(path, body, ctx) {
          await sb.fs.writeBytes({
            path,
            content: await bytes(body),
            callOptions: callOptions(ctx),
          });
        },
        async download(path, ctx) {
          const content = await sb.fs.readBytes({
            path,
            callOptions: callOptions(ctx),
          });
          return new ReadableStream({
            start(controller) {
              controller.enqueue(content);
              controller.close();
            },
          });
        },
        async listDir(path, ctx) {
          const d = await sb.fs.list({ path, callOptions: callOptions(ctx) });
          return [
            ...d.files.map((f) => ({
              name: f.name,
              path: f.path,
              type: "file" as const,
            })),
            ...d.subdirectories.map((f) => ({
              name: f.name,
              path: f.path,
              type: "dir" as const,
            })),
          ];
        },
        async mkdir(path, _recursive, ctx) {
          await sb.fs.mkdir({ path, callOptions: callOptions(ctx) });
        },
        async remove(path, recursive, ctx) {
          try {
            await sb.fs.remove({
              path,
              recursive,
              callOptions: callOptions(ctx),
            });
          } catch (error) {
            if (!notFound(error)) throw error;
          }
        },
        async watch(path, cb, recursive, ctx) {
          const controller = new AbortController();
          const signal = ctx.signal
            ? AbortSignal.any([controller.signal, ctx.signal])
            : controller.signal;
          const task = (async () => {
            try {
              for await (const event of sb.fs.watch({
                path,
                recursive,
                callOptions: { signal },
              })) {
                cb({
                  path: event.path,
                  type: event.ops.some(
                    (op) => op === "REMOVE" || op === "RENAME"
                  )
                    ? "delete"
                    : event.ops.includes("CREATE")
                      ? "create"
                      : "modify",
                });
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            }
          })();
          void task.catch(() => undefined);
          return async () => {
            controller.abort();
            await task;
          };
        },
        async exposePort(port, popts, ctx) {
          const p = await sb.previews.create({
            name: `sbox-${port}`,
            port,
            public: !popts.private,
            createIfNotExists: true,
            callOptions: callOptions(ctx),
          });
          // createIfNotExists returns unchanged settings. Always honor requested privacy on reuse.
          const desired = !popts.private;
          const updated =
            p.public === desired
              ? p
              : await sb.previews.update({
                  name: p.name,
                  public: desired,
                  callOptions: callOptions(ctx),
                });
          return preview(updated, ctx);
        },
        async unexposePort(port, ctx) {
          for await (const p of sb.previews.list({
            callOptions: callOptions(ctx),
          })) {
            if (p.port === port)
              await sb.previews.delete({
                name: p.name,
                callOptions: callOptions(ctx),
              });
          }
        },
        async listPorts(ctx) {
          const out: Preview[] = [];
          for await (const p of sb.previews.list({
            callOptions: callOptions(ctx),
          })) {
            if (p.status === "DEPLOYED" || p.status === "DEPLOYING")
              out.push(await preview(p, ctx));
          }
          return out;
        },
        async getMetrics(ctx) {
          const api = c.withOptions({
            headers: { ...(opts.teamId ? { "X-Team-Id": opts.teamId } : {}) },
          }).rawApi;
          const raw = await api.getSandboxMetrics({
            sandbox_name: name,
            params: { mode: "CURRENT", team_id: opts.teamId },
          });
          const current = await c.getInfo({
            name,
            callOptions: callOptions(ctx),
          });
          const sample = raw.metric_values.at(-1);
          const value = (metric: string) => {
            const idx = raw.metric_descriptors.findIndex(
              (d) => d.name === metric
            );
            const desc = raw.metric_descriptors[idx];
            const stat =
              desc?.label_sets.findIndex((l) => l.stat === "avg") ?? -1;
            return stat < 0
              ? undefined
              : (sample?.values[idx]?.[stat] ?? undefined);
          };
          const cores = value("baseten_sandbox_cpu_usage_cores");
          const used = value("baseten_sandbox_memory_bytes");
          const allocated =
            current.memory === undefined
              ? undefined
              : cpuForMemory(current.memory);
          return {
            timestamp: new Date(
              sample?.start_epoch_millis ?? raw.end_epoch_millis
            ),
            cpuPercent:
              cores !== undefined && allocated !== undefined
                ? (cores / allocated) * 100
                : undefined,
            memoryUsedMB: used === undefined ? undefined : used / 1_048_576,
            memoryTotalMB: current.memory,
            raw,
          };
        },
      };
    }
    const templates: DriverTemplates = {
      async build(spec, bopts, ctx) {
        if (
          spec.startCmd !== undefined ||
          spec.readyCmd !== undefined ||
          spec.resources
        )
          invalid(
            "Baseten template default resources, startCmd and readyCmd are unavailable; use Dockerfile instructions and create resources"
          );
        const c = await client(ctx);
        const source = spec.source;
        const name = imageName(spec.name, spec.cacheKey);
        bopts.onEvent({ type: "status", status: "building" });
        let request: Parameters<SandboxClient["images"]["push"]>[0];
        const common = {
          name,
          wait: true,
          callOptions: { signal: bopts.signal ?? ctx.signal },
        };
        if (source.image !== undefined) {
          if (source.registryAuth)
            invalid(
              "Registry auth is unavailable for builder-based imports; push an authenticated image with the raw SDK"
            );
          const m = await (mod ??= import("@basetenlabs/sandbox"));
          let builder = m.ImageBuilder.fromRegistry(source.image);
          if (spec.env) builder = builder.env(spec.env);
          if (spec.workdir) builder = builder.workdir(spec.workdir);
          if (spec.user) builder = builder.user(spec.user);
          request = { ...common, builder };
        } else if (source.dockerfile === undefined) {
          invalid(
            "Baseten templates accept Dockerfiles or registry images only"
          );
        } else {
          const dockerfile = source.dockerfile;
          // Preserve the whole Dockerfile, including multistage builds and heredocs.
          if (spec.env || spec.workdir || spec.user)
            invalid(
              "Set env, workdir and user directly in the Dockerfile for Dockerfile builds"
            );
          const context = await loadTemplateContext(source.context);
          const files: Record<string, Uint8Array | string> =
            Object.fromEntries(context);
          files.Dockerfile = dockerfile;
          request = { ...common, files };
        }
        const built = await c.images.push(request);
        return imageRef(built, spec.cacheKey);
      },
      async lookup(key, ctx) {
        const c = await client(ctx);
        const bare = key.replace(/:[^/]+$/, "");
        try {
          const raw = await c.images.getInfo({
            name: bare,
            callOptions: callOptions(ctx),
          });
          if (raw.status === "BUILT") return imageRef(raw);
        } catch (error) {
          if (!notFound(error)) throw error;
        }
        for await (const raw of c.images.list({
          callOptions: callOptions(ctx),
        })) {
          if (
            (raw.name.endsWith(`-${key.slice(0, 40)}`) || raw.name === bare) &&
            raw.status === "BUILT"
          )
            return imageRef(raw, key);
        }
        return undefined;
      },
      async *list(ctx) {
        for await (const raw of (await client(ctx)).images.list({
          callOptions: callOptions(ctx),
        }))
          if (raw.status === "BUILT") yield imageRef(raw);
      },
      async delete(id, ctx) {
        await (
          await client(ctx)
        ).images.delete({
          name: id.replace(/:[^/]+$/, ""),
          callOptions: callOptions(ctx),
        });
      },
    };
    const volumes: DriverVolumes = {
      async create(spec, ctx) {
        return volumeInfo(
          await (
            await client(ctx)
          ).volumes.create({
            name: spec.name,
            size: spec.sizeMB ?? 1024,
            region: spec.region ?? opts.region,
            callOptions: callOptions(ctx),
          })
        );
      },
      async get(name, ctx) {
        try {
          return volumeInfo(
            await (
              await client(ctx)
            ).volumes.getInfo({ name, callOptions: callOptions(ctx) })
          );
        } catch (error) {
          if (notFound(error)) return undefined;
          throw error;
        }
      },
      async *list(ctx) {
        for await (const v of (await client(ctx)).volumes.list({
          callOptions: callOptions(ctx),
        }))
          yield volumeInfo(v);
      },
      async delete(name, ctx) {
        await (
          await client(ctx)
        ).volumes.delete({ name, callOptions: callOptions(ctx) });
      },
    };
    const create = async (
      spec: ResolvedSandboxSpec,
      ctx: CallContext,
      reuse = false
    ) => {
      const request = basetenCreateRequest(spec, opts);
      const c = await client(ctx);
      const name =
        spec.name ??
        (ctx.idempotencyKey
          ? await basetenName(ctx.idempotencyKey)
          : undefined);
      const key = ctx.idempotencyKey
        ? await basetenName(ctx.idempotencyKey)
        : undefined;
      const labels = {
        ...request.labels,
        ...(key ? { "sbox-idempotency-key": key } : {}),
      };
      try {
        return handle(
          c,
          await c.create({
            ...request,
            name,
            labels,
            createIfNotExists: reuse || (!spec.name && !!ctx.idempotencyKey),
            callOptions: callOptions(ctx),
          })
        );
      } catch (error) {
        // A named create may retry a lost response, but a different request must conflict.
        if (
          !reuse &&
          name &&
          key &&
          mapBasetenError(error)?.code === "Conflict"
        ) {
          const existing = await c.getInfo({
            name,
            callOptions: callOptions(ctx),
          });
          if (
            existing.labels["sbox-idempotency-key"] === key &&
            existing.status !== "TERMINATED" &&
            existing.status !== "DELETING"
          ) {
            return handle(
              c,
              await c.get({ info: existing, callOptions: callOptions(ctx) })
            );
          }
        }
        throw error;
      }
    };
    const provider: SandboxProvider<BasetenCaps, BasetenRaw> = {
      name: PROVIDER,
      capabilities: BASETEN_CAPS,
      flags: FLAGS,
      mapError: mapBasetenError,
      templates,
      volumes,
      create,
      getOrCreate(spec, ctx) {
        return create(spec, ctx, true);
      },
      async connect(name, ctx) {
        const c = await client(ctx);
        return handle(c, await c.get({ name, callOptions: callOptions(ctx) }));
      },
      async *list(filter, ctx) {
        if (filter?.limit !== undefined && filter.limit <= 0) return;
        let n = 0;
        for await (const raw of (await client(ctx)).list({
          pageSize: 100,
          callOptions: callOptions(ctx),
        })) {
          const entry = info(raw);
          if (filter?.state && entry.state !== filter.state) continue;
          if (
            Object.entries(filter?.metadata ?? {}).some(
              ([k, v]) => entry.metadata[k] !== v
            )
          )
            continue;
          yield entry;
          if (filter?.limit !== undefined && ++n >= filter.limit) return;
        }
      },
      async verify(ctx) {
        // Async iteration is lazy. next() is necessary; constructing the iterator authenticates nothing.
        const page = (await client(ctx)).list({
          pageSize: 1,
          callOptions: callOptions(ctx),
        });
        try {
          await page.next();
        } finally {
          await page.return();
        }
        return opts.teamId ? { account: opts.teamId } : undefined;
      },
    };
    return provider;
  }
);
