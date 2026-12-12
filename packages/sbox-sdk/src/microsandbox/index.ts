/** Microsandbox 0.8.3: explicit retained contexts, with no ambient backend mutation. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix } from "node:path";

import type {
  Checkpoint,
  CreationProgressCreate,
  Context,
  FsEntryKind,
  NetworkPolicy,
  Sandbox as NativeSandbox,
  SandboxBuilder,
  SandboxStatus,
  Volume,
} from "microsandbox";

import { SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  CapabilityMap,
  DriverHandle,
  DriverPty,
  EgressPolicy,
  FileBody,
  FileType,
  Preview,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SandboxState,
  SnapshotRef,
  VolumeInfo,
} from "../adapter/index.js";
import { withPeerInstallHint } from "../internal/errors.js";
import { acquire, checkAbort, exec } from "./execution.js";
import { attach, spawn } from "./jobs.js";

export interface MicrosandboxOptions {
  /** OCI image used unless create.template is set. Default: alpine:3.22. */
  image?: string;
  /** Local SDK state directory, independent of other factories. */
  home?: string;
  configPath?: string;
}

export interface MicrosandboxCloudOptions {
  image?: string;
  /** Defaults to MSB_API_KEY. */
  apiKey?: string;
  /** Defaults to MSB_API_URL or https://api.microsandbox.dev. */
  apiUrl?: string;
  /** Select a stored remote profile instead of explicit URL/key options. */
  profile?: string;
  requestTimeoutMs?: number;
}

export const MICROSANDBOX_CAPS = {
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
  pty: "native",
  region: "unsupported",
  secretsVault: "unsupported",
  setTimeout: "unsupported",
  snapshot: "native",
  ssh: "unsupported",
  statefulKernel: "unsupported",
  stdin: "native",
  stop: "native",
  streaming: "native",
  templateBuild: "unsupported",
  volumes: "native",
} as const satisfies CapabilityMap;

export const MICROSANDBOX_CLOUD_CAPS = {
  ...MICROSANDBOX_CAPS,
  background: "unsupported",
  // Service's static API has no retained Context in 0.8.3. Calling it would
  // route via process-wide MSB_BACKEND/profile instead of this factory.
  exposePort: "unsupported",
  fork: "unsupported",
  killProcess: "unsupported",
  metrics: "unsupported",
  pause: "unsupported",
} as const satisfies CapabilityMap;

export type MicrosandboxCaps = typeof MICROSANDBOX_CAPS;
export type MicrosandboxCloudCaps = typeof MICROSANDBOX_CLOUD_CAPS;
export type MicrosandboxRaw = NativeSandbox;
type Mod = typeof import("microsandbox");
let modulePromise: Promise<Mod> | undefined;
const sdk = () => (modulePromise ??= import("microsandbox"));
const PROVIDER = "microsandbox";

/**
 * The `@superradcompany/microsandbox-<triple>` package carrying this host's
 * native binding — mirrors the napi-rs loader table in
 * `microsandbox/native/index.cjs`. Undefined on a platform with no package.
 */
export function microsandboxPlatformPackage(): string | undefined {
  if (typeof process === "undefined") {
    return undefined;
  }
  const { arch, platform } = process;
  let triple: string | undefined;
  if (platform === "darwin") {
    triple = `darwin-${arch}`;
  } else if (platform === "linux") {
    const glibc = (
      process.report?.getReport?.() as
        | { header?: { glibcVersionRuntime?: string } }
        | undefined
    )?.header?.glibcVersionRuntime;
    triple = `linux-${arch}-${glibc === undefined ? "musl" : "gnu"}`;
  } else if (platform === "win32") {
    triple = `win32-${arch}-msvc`;
  } else if (platform === "android") {
    triple = `android-${arch === "arm" ? "arm-eabi" : arch}`;
  } else if (platform === "freebsd") {
    triple = `freebsd-${arch}`;
  }
  return triple ? `@superradcompany/microsandbox-${triple}` : undefined;
}

/** Version of the installed `microsandbox` package, when resolvable. */
export function microsandboxSdkVersion(): string | undefined {
  try {
    const req = createRequire(import.meta.url);
    // `microsandbox/package.json` is not exported, so walk up from the entry
    // to the manifest that names the package, whatever its layout.
    let dir = dirname(req.resolve("microsandbox"));
    for (;;) {
      try {
        const pkg = JSON.parse(
          readFileSync(join(dir, "package.json"), "utf-8")
        ) as { name?: unknown; version?: unknown };
        if (pkg.name === "microsandbox") {
          return typeof pkg.version === "string" ? pkg.version : undefined;
        }
      } catch {
        // no manifest at this level; keep walking up
      }
      const parent = dirname(dir);
      if (parent === dir) {
        return undefined;
      }
      dir = parent;
    }
  } catch {
    return undefined;
  }
}

/** `npm install` line that restores the missing binding (for error hints). */
export function microsandboxBindingInstall(): string {
  const pkg = microsandboxPlatformPackage();
  const version = microsandboxSdkVersion();
  const spec =
    pkg === undefined
      ? "@microsandbox/local"
      : `${pkg}${version ? `@${version}` : ""}`;
  return `npm install ${spec}`;
}

/**
 * `sbox doctor` hook: the npm package can install while its platform binary
 * does not (npm's optional-dependency bug), so resolve AND load the binding.
 */
export function checkNativeBinding():
  | { ok: true }
  | { ok: false; message: string } {
  try {
    createRequire(import.meta.url)("microsandbox/native");
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Cannot find native binding")) {
      return {
        ok: false,
        message: `native binding missing — run: ${microsandboxBindingInstall()}`,
      };
    }
    if (/Cannot find (?:module|package) 'microsandbox/.test(message)) {
      return {
        ok: false,
        message:
          "provider SDK 'microsandbox' is missing — run: npm install microsandbox",
      };
    }
    return { ok: false, message: `native binding failed to load: ${message}` };
  }
}

/** Turn a missing-binding throw into a SandboxError naming the platform pkg. */
function bindingError(error: unknown, remote: boolean): unknown {
  if (
    !(error instanceof Error) ||
    !error.message.includes("Cannot find native binding")
  ) {
    return error;
  }
  return new SandboxError(
    "Provider",
    remote
      ? `no microsandbox binding available — run: npm install @microsandbox/remote, or ${microsandboxBindingInstall()}`
      : `the microsandbox native binding is missing for this platform — run: ${microsandboxBindingInstall()}`,
    { cause: error, provider: remote ? "microsandbox-cloud" : PROVIDER }
  );
}
const SOURCE_LABEL = "sbox.source";

function unsupported(feature: string): never {
  throw new SandboxError(
    "NotSupported",
    `Microsandbox 0.8.3 cannot map ${feature}`,
    {
      provider: PROVIDER,
      retryable: false,
    }
  );
}

function positive(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SandboxError(
      "Validation",
      `${field} must be a positive integer`,
      {
        provider: PROVIDER,
      }
    );
  }
  return value;
}

export function mapMicrosandboxStatus(status: SandboxStatus): SandboxState {
  switch (status) {
    case "created":
    case "starting":
      return "creating";
    case "running":
      return "running";
    case "paused":
      return "paused";
    case "draining":
      return "suspending";
    case "stopped":
      return "stopped";
    case "crashed":
      return "error";
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function mapMicrosandboxError(error: unknown): SandboxError {
  if (error instanceof SandboxError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  const statusValue =
    error && typeof error === "object" && "status" in error
      ? error.status
      : undefined;
  const status =
    typeof statusValue === "number"
      ? statusValue
      : Number(/\b([45]\d\d)\b/.exec(message)?.[1]) || undefined;
  let normalized: ConstructorParameters<typeof SandboxError>[0] = "Provider";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|forbidden|invalid api key/i.test(message)
  ) {
    normalized = "Unauthorized";
  } else if (
    status === 404 ||
    code.endsWith("NotFound") ||
    /not found|no such file|ENOENT/i.test(message)
  ) {
    normalized = "NotFound";
  } else if (
    status === 409 ||
    /AlreadyExists$|InUse$|sandboxReplaced|sandboxStillRunning/.test(code)
  ) {
    normalized = "Conflict";
  } else if (
    status === 429 ||
    /quota|rate limit|resource exhausted/i.test(message)
  ) {
    normalized = "QuotaExceeded";
  } else if (
    status === 408 ||
    status === 504 ||
    /Timeout$|TimedOut$/.test(code) ||
    /timed? ?out|deadline exceeded/i.test(message) ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    normalized = "Timeout";
  } else if (code === "unsupported" || code === "unsupportedOperation") {
    normalized = "NotSupported";
  } else if (
    code === "invalidConfig" ||
    error instanceof RangeError ||
    error instanceof TypeError
  ) {
    normalized = "Validation";
  }
  return new SandboxError(normalized, withPeerInstallHint(message, error), {
    aborted: error instanceof Error && error.name === "AbortError",
    cause: error,
    provider: PROVIDER,
    status,
  });
}

/** Microsandbox rules are ordered, first-match-wins. Denials precede allows. */
export function toNetworkPolicy(policy: EgressPolicy): NetworkPolicy {
  if (policy.inject?.length) {
    unsupported(
      "network.inject: placeholder substitution does not insert headers"
    );
  }
  const destination = (
    kind: "domain" | "cidr",
    value: string
  ): NetworkPolicy["rules"][number]["destination"] => {
    if (kind === "cidr") {
      return { cidr: value, kind: "cidr" };
    }
    if (value.startsWith("*.")) {
      return { kind: "domainSuffix", suffix: value.slice(2) };
    }
    return { domain: value, kind: "domain" };
  };
  const rules: NetworkPolicy["rules"][number][] = [];
  const add = (
    action: "allow" | "deny",
    domains: string[] = [],
    cidrs: string[] = []
  ) => {
    for (const [kind, values] of [
      ["domain", domains],
      ["cidr", cidrs],
    ] as const) {
      for (const value of values) {
        rules.push({
          action,
          destination: destination(kind, value),
          direction: "egress",
          ports: [],
          protocols: [],
        });
      }
    }
  };
  add("deny", policy.deny?.domains, policy.deny?.cidrs);
  if (policy.mode === "allow-list") {
    add("allow", policy.domains, policy.cidrs);
    // Domain policy requires the sandbox DNS proxy. This is the SDK's allowDns rule.
    rules.push({
      action: "allow",
      destination: { kind: "group", group: "host" },
      direction: "egress",
      ports: [{ start: 53, end: 53 }],
      protocols: ["tcp", "udp"],
    });
  } else if (policy.domains?.length || policy.cidrs?.length) {
    unsupported("domains/cidrs outside allow-list mode");
  }
  return {
    defaultEgress: policy.mode === "allow-all" ? "allow" : "deny",
    defaultIngress: "allow",
    rules,
  };
}

export function sandboxName(
  spec: ResolvedSandboxSpec,
  ctx: CallContext
): string {
  const key = ctx.idempotencyKey ?? spec.idempotencyKey;
  return (
    spec.name ??
    `sbox-${key ? createHash("sha256").update(key).digest("hex").slice(0, 32) : randomUUID()}`
  );
}

function validateSpec(spec: ResolvedSandboxSpec, remote: boolean): void {
  if (spec.region !== undefined) {
    unsupported("region");
  }
  if (spec.previewVisibility === "private") {
    unsupported("private previews");
  }
  const resources = spec.resources;
  if (
    resources?.shmMB !== undefined ||
    resources?.gpu !== undefined ||
    resources?.gpuCount !== undefined
  ) {
    unsupported("shmMB/GPU resources");
  }
  for (const [field, value] of Object.entries(resources ?? {})) {
    if (typeof value === "number") {
      positive(value, `resources.${field}`);
    }
  }
  const lifecycle = spec.lifecycle;
  if (
    lifecycle?.autoResume === true ||
    (lifecycle?.onIdle !== undefined && lifecycle.onIdle !== "stop")
  ) {
    unsupported("autoResume or lifecycle.onIdle other than stop");
  }
  for (const [field, value] of [
    ["idleTimeoutMs", lifecycle?.idleTimeoutMs],
    ["maxAgeMs", lifecycle?.maxAgeMs],
  ] as const) {
    if (value !== undefined) {
      positive(value, field);
      if (value % 1000 !== 0) {
        unsupported(`${field} below whole-second precision`);
      }
    }
  }
  if (
    spec.templateRef &&
    spec.templateRef.provider !== (remote ? "microsandbox-cloud" : PROVIDER)
  ) {
    unsupported("a templateRef from another provider");
  }
  if (spec.fromSnapshot && (spec.template || spec.templateRef)) {
    unsupported("template and fromSnapshot together");
  }
  if (
    spec.fromSnapshot &&
    (resources?.diskMB !== undefined || spec.network || spec.secrets?.length)
  ) {
    unsupported("disk size, network or secrets overrides during restore");
  }
  if (remote && spec.ports?.length) {
    unsupported("published host ports on cloud");
  }
  for (const port of spec.ports ?? []) {
    positive(port, "port");
    if (port > 65_535) {
      throw new SandboxError("Validation", "port must be at most 65535");
    }
  }
  if (spec.network) {
    toNetworkPolicy(spec.network);
  }
  for (const secret of spec.secrets ?? []) {
    if (secret.mode === "egress" || secret.value === undefined) {
      unsupported(
        "egress SecretRef or vault lookup; use explicit inline env values"
      );
    }
    const key = secret.envVar ?? secret.name;
    if (key in (spec.env ?? {})) {
      throw new SandboxError("Validation", `Secret conflicts with env.${key}`);
    }
  }
}

function configureCreate(
  builder: SandboxBuilder,
  spec: ResolvedSandboxSpec,
  image: string
): SandboxBuilder {
  builder
    .image(spec.template ?? spec.templateRef?.id ?? image)
    .detached(true)
    .ephemeral(false);
  if (spec.env) {
    builder.envs(spec.env);
  }
  if (spec.metadata) {
    builder.labels(spec.metadata);
  }
  for (const secret of spec.secrets ?? []) {
    if (secret.value !== undefined) {
      builder.env(secret.envVar ?? secret.name, secret.value);
    }
  }
  if (spec.resources?.vcpus !== undefined) {
    builder.cpus(spec.resources.vcpus);
  }
  if (spec.resources?.memoryMB !== undefined) {
    builder.memory(spec.resources.memoryMB);
  }
  if (spec.resources?.diskMB !== undefined) {
    builder.rootDisk(spec.resources.diskMB);
  }
  if (spec.lifecycle?.idleTimeoutMs !== undefined) {
    builder.idleTimeoutSeconds(spec.lifecycle.idleTimeoutMs / 1000);
  }
  if (spec.lifecycle?.maxAgeMs !== undefined) {
    builder.maxDurationSeconds(spec.lifecycle.maxAgeMs / 1000);
  }
  if (spec.network) {
    builder.network((b) => b.policy(toNetworkPolicy(spec.network!)));
  }
  for (const mount of spec.volumes ?? []) {
    builder.volume(mount.mountPath, (b) => {
      b.named(mount.id);
      if (mount.readOnly) {
        b.readonly();
      }
      return b;
    });
  }
  for (const port of spec.ports ?? []) {
    builder.portBind("127.0.0.1", port, port);
  }
  return builder;
}

async function sandboxInfo(
  raw: NativeSandbox,
  remote = false
): Promise<SandboxInfo> {
  const [info, config] = await Promise.all([raw.info(), raw.config()]);
  return {
    createdAt: info.createdAt ? new Date(info.createdAt) : undefined,
    id: info.id,
    metadata: config.spec.labels,
    name: info.name,
    provider: remote ? "microsandbox-cloud" : PROVIDER,
    raw: info,
    state: mapMicrosandboxStatus(info.status),
  };
}

async function* allSandboxes(context: Context, ctx: CallContext) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    checkAbort(ctx.signal);
    const currentCursor = cursor;
    const page = await context.sandboxes.listWith((b) => {
      b.limit(100);
      if (currentCursor) {
        b.cursor(currentCursor);
      }
      return b;
    });
    yield* page.sandboxes;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) {
      throw new SandboxError(
        "Provider",
        "Microsandbox repeated a pagination cursor"
      );
    }
    if (cursor) {
      seen.add(cursor);
    }
  } while (cursor);
}

async function findSandbox(
  context: Context,
  id: string,
  ctx: CallContext
): Promise<NativeSandbox> {
  try {
    return await context.sandboxes.get(id);
  } catch (error) {
    if (mapMicrosandboxError(error).code !== "NotFound") {
      throw error;
    }
  }
  for await (const raw of allSandboxes(context, ctx)) {
    if (raw.id === id) {
      return raw;
    }
  }
  throw new SandboxError("NotFound", `Microsandbox sandbox ${id} not found`);
}

function fileType(kind: FsEntryKind): FileType {
  if (kind === "other") {
    unsupported("filesystem entry kind 'other'");
  }
  return kind === "directory" ? "dir" : kind;
}

function snapshotRef(snapshot: Checkpoint, remote = false): SnapshotRef {
  return {
    createdAt: new Date(snapshot.createdAt),
    id: snapshot.reference,
    includesMemory: snapshot.scope === "full",
    name: snapshot.name ?? undefined,
    provider: remote ? "microsandbox-cloud" : PROVIDER,
    raw: snapshot,
  };
}

async function volumeInfo(volume: Volume): Promise<VolumeInfo> {
  const info = await volume.info();
  return {
    createdAt: info.createdAt ?? undefined,
    // Mount builders select existing named volumes by name.
    id: info.name,
    name: info.name,
    raw: info,
    sizeMB:
      info.quotaMib ??
      (info.capacityBytes === null
        ? undefined
        : info.capacityBytes / 1024 ** 2),
  };
}

async function writeBody(
  raw: NativeSandbox,
  path: string,
  body: FileBody
): Promise<void> {
  if (!(body instanceof ReadableStream)) {
    await raw.fs().write(path, body);
    return;
  }
  const sink = await raw.fs().writeStream(path);
  const reader = body.getReader();
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      await sink.write(next.value);
    }
    await sink.close();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    await sink[Symbol.asyncDispose]();
  }
}

function preview(port: number, hostPort: number): Preview {
  return {
    auth: { type: "public" },
    port,
    url: `http://127.0.0.1:${hostPort}`,
    wsUrl: `ws://127.0.0.1:${hostPort}`,
  };
}

function handle(
  raw: NativeSandbox,
  remote: boolean
): DriverHandle<NativeSandbox> {
  const ptys = new Map<string, DriverPty>();
  const base: DriverHandle<NativeSandbox> = {
    id: raw.id,
    name: raw.name,
    raw,
    async destroy() {
      await raw.destroy(remote ? undefined : { force: true });
      ptys.clear();
    },
    exec: (cmd, opts, ctx) => exec(raw, cmd, opts, ctx),
    getInfo: () => sandboxInfo(raw, remote),
    readFile: (path) => raw.fs().read(path),
    writeFile: (path, data) => raw.fs().write(path, data),
    async listDir(path) {
      return (await raw.fs().list(path)).map((entry) => ({
        name: posix.basename(entry.path),
        path: entry.path.startsWith("/")
          ? entry.path
          : posix.join(path, entry.path),
        type: fileType(entry.kind),
      }));
    },
    async mkdir(path, recursive) {
      if (!recursive) {
        await raw.fs().mkdir(path);
        return;
      }
      const absolute = path.startsWith("/");
      let parent = absolute ? "/" : ".";
      for (const part of path.split("/").filter(Boolean)) {
        parent = posix.join(parent, part);
        if (!(await raw.fs().exists(parent))) {
          await raw.fs().mkdir(parent);
        }
      }
    },
    async remove(path, recursive, ctx) {
      const info = await raw.fs().stat(path);
      if (info.kind !== "directory") {
        await raw.fs().remove(path);
        return;
      }
      // Native removeDir is recursive. Preserve non-recursive SDK semantics.
      if (!recursive && (await raw.fs().list(path)).length > 0) {
        throw new SandboxError("Conflict", `Directory is not empty: ${path}`);
      }
      if (recursive) {
        for (const child of await raw.fs().list(path)) {
          const childPath = child.path.startsWith("/")
            ? child.path
            : posix.join(path, child.path);
          await base.remove!(childPath, true, ctx);
        }
      }
      await raw.fs().removeDir(path);
    },
    rename: (from, to) => raw.fs().rename(from, to),
    async stat(path) {
      const info = await raw.fs().stat(path);
      return {
        mtime: info.modified ?? undefined,
        path,
        size: info.size,
        type: fileType(info.kind),
      };
    },
    upload: (path, data) => writeBody(raw, path, data),
    async download(path) {
      const stream = await raw.fs().readStream(path);
      return new ReadableStream<Uint8Array>({
        async cancel() {
          await stream[Symbol.asyncDispose]();
        },
        async pull(controller) {
          try {
            const chunk = await stream.recv();
            if (chunk === null) {
              controller.close();
              await stream[Symbol.asyncDispose]();
            } else {
              controller.enqueue(chunk);
            }
          } catch (error) {
            controller.error(mapMicrosandboxError(error));
            await stream[Symbol.asyncDispose]().catch(() => {});
          }
        },
      });
    },
    stop: () => raw.stop(),
    async resume() {
      await ((await raw.status()) === "paused"
        ? raw.resume()
        : raw.ensureRunning());
    },
    async createPty(opts, ctx) {
      const driver = exec(raw, opts.cmd ?? "/bin/sh", opts, ctx, true);
      const id = await driver.pid;
      try {
        if (opts.cols !== undefined || opts.rows !== undefined) {
          await driver.resize(opts.rows ?? 24, opts.cols ?? 80);
        }
      } catch (error) {
        await driver.kill().catch(() => {});
        throw error;
      }
      const done = (async () => {
        let code: number | undefined;
        for await (const event of driver) {
          if (event.type === "exit") {
            code = event.exitCode;
          }
        }
        if (code === undefined) {
          throw new SandboxError(
            "Provider",
            "Microsandbox PTY ended without exit"
          );
        }
        return code;
      })();
      void done.finally(() => ptys.delete(id)).catch(() => {});
      const pty: DriverPty = {
        id,
        kill: () => driver.kill(),
        output: {
          async *[Symbol.asyncIterator]() {
            for await (const event of driver) {
              if (event.type !== "exit") {
                yield new TextEncoder().encode(event.data);
              }
            }
          },
        },
        resize: (cols, rows) => driver.resize(rows, cols),
        wait: () => done,
        write: (data) => driver.writeStdin!(data),
      };
      ptys.set(id, pty);
      return pty;
    },
    connectPty(id) {
      const pty = ptys.get(id);
      if (!pty) {
        throw new SandboxError(
          "NotFound",
          `PTY ${id} is not attached to this handle`
        );
      }
      return pty;
    },
    async snapshot(opts) {
      if (remote && opts.mode === "memory") {
        unsupported("cloud memory snapshots");
      }
      if (remote && (await raw.status()) !== "stopped") {
        unsupported("cloud snapshot of a running sandbox; call stop() first");
      }
      const name = opts.name ?? `sbox-${randomUUID()}`;
      const builder = raw.context.checkpoints
        .builder(name)
        .fromSandbox(raw.name)
        .label(SOURCE_LABEL, raw.id);
      if (opts.mode === "memory") {
        builder.full();
      }
      return snapshotRef(await builder.create(), remote);
    },
    async listSnapshots() {
      const result: SnapshotRef[] = [];
      for (const snapshot of await raw.context.checkpoints.list()) {
        if (
          (await snapshot.labels()).some(
            ([key, value]) => key === SOURCE_LABEL && value === raw.id
          )
        ) {
          result.push(snapshotRef(snapshot, remote));
        }
      }
      return result;
    },
    async deleteSnapshot(ref) {
      await (await raw.context.checkpoints.get(ref)).destroy();
    },
  };
  if (remote) {
    return base;
  }
  return {
    ...base,
    pause: () => raw.pause(),
    spawn: (cmd, opts, ctx) => spawn(raw, cmd, opts, ctx),
    async connectProcess(id, ctx) {
      return await attach(await raw.getJob(id), {}, ctx);
    },
    async killProcess(id, signal) {
      const job = await raw.getJob(id);
      if (signal) {
        const { signalNumber } = await import("./execution.js");
        await job.signal(signalNumber(signal));
      } else {
        await job.kill();
      }
    },
    async listProcesses() {
      const processes: { id: string; cmd: string }[] = [];
      let cursor: string | null = null;
      const seen = new Set<string>();
      do {
        const currentCursor = cursor;
        const page = await raw.listJobsWith((b) => {
          b.limit(100);
          if (currentCursor) {
            b.cursor(currentCursor);
          }
          return b;
        });
        for (const job of page.items) {
          if (job.state === "running" || job.state === "starting") {
            processes.push({ cmd: job.command.join(" "), id: job.id });
          }
        }
        cursor = page.nextCursor;
        if (cursor && seen.has(cursor)) {
          throw new SandboxError(
            "Provider",
            "Microsandbox repeated a job cursor"
          );
        }
        if (cursor) {
          seen.add(cursor);
        }
      } while (cursor);
      return processes;
    },
    async getMetrics() {
      const metrics = await raw.metrics();
      return {
        cpuPercent: metrics.cpuPercent,
        diskUsedMB:
          metrics.upperUsedBytes === null
            ? undefined
            : metrics.upperUsedBytes / 1024 ** 2,
        diskTotalMB:
          metrics.upperUsedBytes === null || metrics.upperFreeBytes === null
            ? undefined
            : (metrics.upperUsedBytes + metrics.upperFreeBytes) / 1024 ** 2,
        memoryTotalMB: metrics.memoryLimitBytes / 1024 ** 2,
        memoryUsedMB: metrics.memoryBytes / 1024 ** 2,
        raw: metrics,
        timestamp: metrics.timestamp,
      };
    },
    async fork(count, ctx) {
      positive(count, "fork count");
      checkAbort(ctx.signal);
      const children: NativeSandbox[] = [];
      try {
        // Each returned child is owned before the next request begins.
        for (let i = 0; i < count; i++) {
          children.push(
            await acquire(
              () => raw.fork(`sbox-fork-${randomUUID()}`),
              [ctx.signal],
              (late) => late.destroy({ force: true })
            )
          );
        }
        return children.map((child) => handle(child, false));
      } catch (error) {
        await Promise.allSettled(
          children.map((child) => child.destroy({ force: true }))
        );
        throw error;
      }
    },
    async exposePort(port, opts) {
      if (opts.private) {
        unsupported("private previews");
      }
      positive(port, "port");
      if (port > 65_535) {
        throw new SandboxError("Validation", "port must be at most 65535");
      }
      const plan = await raw.modify({
        ports: [{ guestPort: port, hostBind: "127.0.0.1", hostPort: port }],
        policy: "no_restart",
      });
      if (
        !plan.applied ||
        plan.conflicts.length > 0 ||
        plan.changes.some((change) => change.disposition !== "live")
      ) {
        throw new SandboxError(
          "Conflict",
          "Microsandbox did not apply the port mapping live"
        );
      }
      return preview(port, port);
    },
    async unexposePort(port) {
      const plan = await raw.modify({
        portsRemove: [{ hostBind: "127.0.0.1", hostPort: port }],
        policy: "no_restart",
      });
      if (!plan.applied || plan.conflicts.length > 0) {
        throw new SandboxError(
          "Conflict",
          "Microsandbox did not remove the port mapping"
        );
      }
    },
    async listPorts() {
      const config = await raw.config();
      // Native builder inspection uses camel-case published-port fields.
      const network: unknown = config.spec.network;
      if (
        !network ||
        typeof network !== "object" ||
        !("ports" in network) ||
        !Array.isArray(network.ports)
      ) {
        return [];
      }
      return network.ports.flatMap((entry: unknown) => {
        if (
          entry &&
          typeof entry === "object" &&
          "protocol" in entry &&
          entry.protocol === "tcp" &&
          "hostBind" in entry &&
          entry.hostBind === "127.0.0.1" &&
          "hostPort" in entry &&
          typeof entry.hostPort === "number" &&
          "guestPort" in entry &&
          typeof entry.guestPort === "number"
        ) {
          return [preview(entry.guestPort, entry.hostPort)];
        }
        return [];
      });
    },
  };
}

function provider<Caps extends CapabilityMap>(
  caps: Caps,
  remote: boolean,
  options: MicrosandboxOptions | MicrosandboxCloudOptions,
  destination: (mod: Mod) => Context
): SandboxProvider<Caps, NativeSandbox> {
  let context: Promise<Context> | undefined;
  const getContext = () =>
    (context ??= sdk()
      .then(destination)
      .catch((error: unknown) => {
        context = undefined;
        throw bindingError(error, remote);
      }));
  const make = async (
    spec: ResolvedSandboxSpec,
    ctx: CallContext,
    getOrCreate: boolean
  ) => {
    validateSpec(spec, remote);
    checkAbort(spec.signal, ctx.signal);
    const selected = await getContext();
    const name = sandboxName(spec, ctx);
    if (spec.fromSnapshot) {
      if (getOrCreate) {
        unsupported("getOrCreate with fromSnapshot");
      }
      const snapshot = await selected.checkpoints.get(spec.fromSnapshot);
      const builder = selected.sandboxes.restore(snapshot).name(name);
      if (spec.env) {
        builder.envs(spec.env);
      }
      if (spec.metadata) {
        builder.labels(spec.metadata);
      }
      if (spec.resources?.vcpus !== undefined) {
        builder.cpus(spec.resources.vcpus);
      }
      if (spec.resources?.memoryMB !== undefined) {
        builder.memory(spec.resources.memoryMB);
      }
      if (spec.lifecycle?.maxAgeMs !== undefined) {
        builder.maxDurationSeconds(spec.lifecycle.maxAgeMs / 1000);
      }
      if (spec.lifecycle?.idleTimeoutMs !== undefined) {
        builder.idleTimeoutSeconds(spec.lifecycle.idleTimeoutMs / 1000);
      }
      for (const mount of spec.volumes ?? []) {
        builder.volume(mount.mountPath, (b) => {
          b.named(mount.id);
          return mount.readOnly ? b.readonly() : b;
        });
      }
      for (const port of spec.ports ?? []) {
        builder.portBind("127.0.0.1", port, port);
      }
      return handle(
        await acquire(
          () => builder.restore(),
          [spec.signal, ctx.signal],
          (late) => late.destroy(remote ? undefined : { force: true })
        ),
        remote
      );
    }
    const builder = configureCreate(
      selected.sandboxes.builder(name),
      spec,
      options.image ?? "alpine:3.22"
    );
    if (getOrCreate) {
      // connectOrCreate may attach an existing sandbox. Its lifecycle belongs
      // to the caller who created it, so cancellation must not delete it.
      return handle(
        await acquire(
          () => builder.connectOrCreate(),
          [spec.signal, ctx.signal],
          // Native connectOrCreate cannot distinguish newly-created from
          // pre-existing stopped sandboxes. Never delete an ambiguous name.
          (late) => late.detach()
        ),
        remote
      );
    }
    let creation: CreationProgressCreate | undefined;
    const raw = await acquire(
      async () => {
        creation = await builder.createWithProgress();
        if (spec.signal?.aborted || ctx.signal?.aborted) {
          creation.cancel();
        }
        return await creation.awaitSandbox();
      },
      [spec.signal, ctx.signal],
      (late) => late.destroy(remote ? undefined : { force: true }),
      () => creation?.cancel()
    );
    return handle(raw, remote);
  };
  return {
    capabilities: caps,
    flags: {
      exitCodeNative: true,
      perCommandEnvCwd: true,
      preservesDiskOnStop: true,
      preservesMemoryOnPause: !remote,
      previewBrowserAuth: false,
      previewModel: remote ? "none" : "ip",
      templateSources: [],
      // Unique sandbox name derived from the key (sandboxName); the builder
      // never calls replace(), so a retry gets AlreadyExists, not a twin.
      idempotency: "exact",
      // cpus/memory/rootDisk and the idle/max-duration timers take the values
      // as given (timers in whole seconds; other values throw). validateSpec
      // throws on shmMB and GPU.
      specSupport: { gpu: "rejected", shmMB: "rejected" },
    },
    name: remote ? "microsandbox-cloud" : PROVIDER,
    mapError: mapMicrosandboxError,
    create: (spec, ctx) => make(spec, ctx, false),
    getOrCreate: (spec, ctx) => make(spec, ctx, true),
    async connect(id, ctx) {
      checkAbort(ctx.signal);
      return handle(await findSandbox(await getContext(), id, ctx), remote);
    },
    async *list(filter, ctx) {
      if (filter?.limit !== undefined && filter.limit <= 0) {
        return;
      }
      let count = 0;
      for await (const raw of allSandboxes(await getContext(), ctx)) {
        const info = await sandboxInfo(raw, remote);
        if (filter?.state && info.state !== filter.state) {
          continue;
        }
        if (
          filter?.metadata &&
          !Object.entries(filter.metadata).every(
            ([key, value]) => info.metadata[key] === value
          )
        ) {
          continue;
        }
        yield info;
        count++;
        if (filter?.limit !== undefined && count >= filter.limit) {
          return;
        }
      }
    },
    async verify(ctx) {
      checkAbort(ctx.signal);
      await (await getContext()).sandboxes.listWith((b) => b.limit(1));
      return undefined;
    },
    volumes: {
      async create(spec) {
        if (spec.region !== undefined) {
          unsupported("volume region");
        }
        const builder = (await getContext()).volumes
          .builder(spec.name)
          .directory();
        if (spec.sizeMB !== undefined) {
          builder.quota(positive(spec.sizeMB, "volume sizeMB"));
        }
        return volumeInfo(await builder.create());
      },
      async get(id) {
        try {
          return await volumeInfo(await (await getContext()).volumes.get(id));
        } catch (error) {
          if (mapMicrosandboxError(error).code === "NotFound") {
            return undefined;
          }
          throw error;
        }
      },
      async *list() {
        for (const volume of await (await getContext()).volumes.list()) {
          yield await volumeInfo(volume);
        }
      },
      async delete(id) {
        await (await (await getContext()).volumes.get(id)).destroy();
      },
    },
  };
}

/** Local microVMs. Imports and factories do not load the native addon or boot a VM. */
export function microsandbox(
  options: MicrosandboxOptions = {}
): SandboxProvider<MicrosandboxCaps, NativeSandbox> {
  return provider(
    MICROSANDBOX_CAPS,
    false,
    options,
    (mod) =>
      new mod.LocalContext({
        configPath: options.configPath,
        home: options.home,
      })
  );
}

/** Managed cloud, with its smaller static capability map and a retained destination. */
export function microsandboxCloud(
  options: MicrosandboxCloudOptions = {}
): SandboxProvider<MicrosandboxCloudCaps, NativeSandbox> {
  return provider(MICROSANDBOX_CLOUD_CAPS, true, options, (mod) => {
    if (options.profile) {
      if (
        options.apiKey !== undefined ||
        options.apiUrl !== undefined ||
        options.requestTimeoutMs !== undefined
      ) {
        unsupported("profile together with explicit cloud transport options");
      }
      return new mod.RemoteContext({ profile: options.profile });
    }
    return new mod.RemoteContext({
      apiKey: options.apiKey,
      requestTimeoutMs: options.requestTimeoutMs,
      url: options.apiUrl,
    });
  });
}
