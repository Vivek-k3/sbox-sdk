/**
 * Offline tests for the Blaxel adapter. `@blaxel/core` is replaced by a fake
 * modelled on the real 0.3.x surface the adapter uses: the generated
 * control-plane functions (which take a `client`), `SandboxInstance` built
 * from a record plus `forceUrl` / `headers` for the data plane, and the image
 * builder's credential-free helpers. Exec runs through MiniShell over an
 * in-memory fs, so the full conformance suite runs offline.
 *
 * The fake records the credentials every call carried. The crossing tests
 * against the real SDK live in `blaxel.isolation.test.ts`.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  SandboxCreateConfiguration,
  SandboxSnapshot,
  SandboxInstance as RealSandboxInstance,
} from "@blaxel/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runConformance } from "../conformance/index.js";
import { MiniShell } from "../memory/shell.js";
import type { ShellFs } from "../memory/shell.js";
import {
  BLAXEL_CAPS,
  blaxel,
  blaxelDuration,
  mapBlaxelError,
  mapBlaxelState,
  nameFromIdempotencyKey,
  planDockerfile,
  toBlaxelLifecycle,
  toBlaxelNetwork,
} from "./index.js";

type Mod = typeof import("@blaxel/core");
type ProcessApi = RealSandboxInstance["process"];
type ExecRequest = Parameters<ProcessApi["exec"]>[0];
type ProcessResponse = Awaited<ReturnType<ProcessApi["get"]>>;
type Directory = Awaited<ReturnType<RealSandboxInstance["fs"]["ls"]>>;
type WatchEvent = Parameters<
  Parameters<RealSandboxInstance["fs"]["watch"]>[1]
>[0];
type SnapshotModel = SandboxSnapshot;
type InitConfig = Parameters<Mod["initialize"]>[0];

/** The sandbox body the adapter sends to create / update. */
interface SandboxBody {
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: {
    region?: string;
    network?: SandboxCreateConfiguration["network"];
    lifecycle?: SandboxCreateConfiguration["lifecycle"];
    volumes?: unknown[];
    runtime?: {
      image?: string;
      memory?: number;
      ttl?: string;
      envs?: { name: string; value: string }[];
      ports?: unknown[];
      generation?: string;
    };
  };
}

/** What `new SandboxInstance(config)` receives from the adapter. */
interface InstanceConfig {
  metadata: { name: string; labels?: Record<string, string> };
  spec?: SandboxBody["spec"];
  status?: string;
  forceUrl?: string;
  headers?: Record<string, string>;
}

interface FakeClient {
  getConfig(): { baseUrl?: string; headers?: Record<string, string> };
  interceptors: { request: { _fns: unknown[] } };
}

/** Options of a generated API function, as far as the fake reads them. */
interface ApiOptions {
  client?: FakeClient;
  path?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
}

// ---------------------------------------------------------------------------
// fake @blaxel/core
// ---------------------------------------------------------------------------

class ResponseError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ResponseError";
    this.status = status;
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function norm(p: string): string {
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return `/${parts.join("/")}`;
}
function parent(p: string): string {
  const n = norm(p);
  const i = n.lastIndexOf("/");
  return i <= 0 ? "/" : n.slice(0, i);
}
function base(p: string): string {
  const n = norm(p);
  return n.slice(n.lastIndexOf("/") + 1);
}

class FakeFs {
  files = new Map<string, Uint8Array>();
  dirs = new Set(["/", "/tmp", "/app", "/home"]);
  watchers = new Set<{
    dir: string;
    deep: boolean;
    cb: (e: WatchEvent) => void;
  }>();

  clone(): FakeFs {
    const f = new FakeFs();
    f.files = new Map(this.files);
    f.dirs = new Set(this.dirs);
    return f;
  }
  mkdirp(p: string): void {
    let cur = norm(p);
    const chain: string[] = [];
    while (cur !== "/") {
      chain.unshift(cur);
      cur = parent(cur);
    }
    for (const d of chain) {
      this.dirs.add(d);
    }
  }
  write(p: string, data: Uint8Array): void {
    const n = norm(p);
    const existed = this.files.has(n);
    this.mkdirp(parent(n));
    this.files.set(n, data);
    this.emit(n, existed ? "WRITE" : "CREATE");
  }
  emit(path: string, op: WatchEvent["op"]): void {
    for (const w of this.watchers) {
      const dir = parent(path);
      if (dir === w.dir || (w.deep && dir.startsWith(`${w.dir}/`))) {
        w.cb({ name: base(path), op, path: dir });
      }
    }
  }
  shell(): ShellFs {
    return {
      isDir: (p) => this.dirs.has(norm(p)),
      list: (d) => {
        const dir = norm(d);
        if (!this.dirs.has(dir)) {
          return null;
        }
        const out: { name: string; type: "file" | "dir" }[] = [];
        for (const s of this.dirs) {
          if (s !== dir && parent(s) === dir) {
            out.push({ name: base(s), type: "dir" });
          }
        }
        for (const f of this.files.keys()) {
          if (parent(f) === dir) {
            out.push({ name: base(f), type: "file" });
          }
        }
        return out.toSorted((a, b) => a.name.localeCompare(b.name));
      },
      mkdir: (p, r) => {
        const n = norm(p);
        if (this.dirs.has(n) || this.files.has(n)) {
          return r ? null : `mkdir: cannot create '${p}': File exists`;
        }
        if (!r && !this.dirs.has(parent(n))) {
          return `mkdir: cannot create '${p}': No such file or directory`;
        }
        this.mkdirp(n);
        return null;
      },
      read: (p) => this.files.get(norm(p)) ?? null,
      remove: (p, r, force) => {
        const n = norm(p);
        if (this.files.delete(n)) {
          return null;
        }
        if (this.dirs.has(n)) {
          if (!r) {
            return `rm: cannot remove '${p}': Is a directory`;
          }
          for (const d of [...this.dirs]) {
            if (d === n || d.startsWith(`${n}/`)) {
              this.dirs.delete(d);
            }
          }
          for (const f of [...this.files.keys()]) {
            if (f.startsWith(`${n}/`)) {
              this.files.delete(f);
            }
          }
          return null;
        }
        return force
          ? null
          : `rm: cannot remove '${p}': No such file or directory`;
      },
      rename: (a, b) => {
        const from = norm(a);
        const to = norm(b);
        const data = this.files.get(from);
        if (data) {
          this.files.delete(from);
          this.write(to, data);
          return null;
        }
        if (this.dirs.has(from)) {
          this.mkdirp(to);
          for (const f of [...this.files.keys()]) {
            if (f.startsWith(`${from}/`)) {
              this.write(to + f.slice(from.length), this.files.get(f)!);
              this.files.delete(f);
            }
          }
          for (const d of [...this.dirs]) {
            if (d === from || d.startsWith(`${from}/`)) {
              this.dirs.delete(d);
            }
          }
          return null;
        }
        return `mv: cannot stat '${a}': No such file or directory`;
      },
      stat: (p) => {
        const n = norm(p);
        if (this.dirs.has(n)) {
          return { size: 0, type: "dir" };
        }
        const f = this.files.get(n);
        return f ? { size: f.length, type: "file" } : null;
      },
      write: (p, d) => this.write(p, d),
    };
  }
}

interface ProcRec {
  name: string;
  pid: string;
  command: string;
  workingDir: string;
  status: ProcessResponse["status"];
  exitCode: number;
  stdout: string;
  stderr: string;
  startedAt: string;
  completedAt: string;
  done: Promise<void>;
  ac: AbortController;
  stdin: Uint8Array[];
  listeners: Set<{ out?: (s: string) => void; err?: (s: string) => void }>;
}

interface SandboxRec {
  name: string;
  labels: Record<string, string>;
  status: NonNullable<RealSandboxInstance["status"]>;
  createdAt: string;
  config: SandboxCreateConfiguration;
  fs: FakeFs;
  procs: Map<string, ProcRec>;
  previews: Map<string, PreviewRec>;
  network: SandboxCreateConfiguration["network"];
  ttl?: string;
}

interface SnapRec {
  model: SnapshotModel;
  fs: FakeFs;
}

interface PreviewRec {
  name: string;
  port: number;
  public: boolean;
}

interface VolumeRec {
  metadata: { name: string; displayName?: string; createdAt?: string };
  spec: { size?: number; region?: string };
}

/** The "zip" the fake image builder hands to the upload. */
interface FakeZip {
  baseImage: string;
  instructions: string[];
  files: [string, string][];
  dockerConfig?: unknown;
}

const UPLOAD_HOST = "upload.blaxel.test";

class World {
  sandboxes = new Map<string, SandboxRec>();
  snapshots = new Map<string, SnapRec>();
  images = new Map<string, Map<string, Uint8Array>>();
  volumes = new Map<string, VolumeRec>();
  pageSize = 2;
  calls: { method: string; args: unknown[] }[] = [];
  /** `authorization` of the client each control-plane call was made with. */
  apiAuth: { method: string; auth: string | undefined }[] = [];
  /** How each data-plane instance was bound. */
  instances: {
    name: string;
    forceUrl: string | undefined;
    auth: string | undefined;
  }[] = [];
  initialize = vi.fn((_cfg: InitConfig) => {});
  counter = 0;
  /** Workspace of the SDK's process-wide login (ambient mode). */
  ambientWorkspace = "";
  /** Model an SDK whose forced-URL client ignores the instance headers. */
  unscopedClient = false;
  /** Answers queued for the next creates, before any real handling. */
  createFailures: { status: number; code: string | number }[] = [];
  /** Create the sandbox, but answer the create itself with a 504. */
  createTimesOutAtEdge = false;
  realFetch: typeof fetch = globalThis.fetch;

  reset(): void {
    this.sandboxes.clear();
    this.snapshots.clear();
    this.images.clear();
    this.volumes.clear();
    this.calls = [];
    this.apiAuth = [];
    this.instances = [];
    this.initialize.mockClear();
    this.ambientWorkspace = "";
    this.unscopedClient = false;
    this.createFailures = [];
    this.createTimesOutAtEdge = false;
  }

  record(method: string, ...args: unknown[]): void {
    this.calls.push({ args, method });
  }

  callsOf(method: string): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }

  mustGet(name: string): SandboxRec {
    const rec = this.sandboxes.get(name);
    if (!rec || rec.status === "TERMINATED") {
      throw new ResponseError(404, `Sandbox ${name} not found`);
    }
    return rec;
  }

  spawnRecord(config: SandboxCreateConfiguration, fs?: FakeFs): SandboxRec {
    const name = config.name ?? `auto-${++this.counter}`;
    const seeded = fs ?? new FakeFs();
    const tpl = config.image ? this.images.get(config.image) : undefined;
    if (config.image && config.image.startsWith("sandbox/") && !tpl) {
      throw new ResponseError(400, `image ${config.image} not found`);
    }
    for (const [p, d] of tpl ?? []) {
      seeded.write(p, d);
    }
    const rec: SandboxRec = {
      config,
      createdAt: new Date().toISOString(),
      fs: seeded,
      labels: { ...config.labels },
      name,
      network: config.network,
      previews: new Map(),
      procs: new Map(),
      status: "DEPLOYED",
      ttl: config.ttl,
    };
    this.sandboxes.set(name, rec);
    return rec;
  }

  /** The record as the control plane returns it. */
  model(rec: SandboxRec) {
    return {
      metadata: {
        createdAt: rec.createdAt,
        labels: { ...rec.labels },
        name: rec.name,
        url: `https://run.blaxel.test/${rec.name}`,
      },
      spec: {
        network: rec.network,
        runtime: { image: rec.config.image, ttl: rec.ttl },
      },
      status: rec.status,
    };
  }

  /** The signed-URL upload of an image build: no credentials involved. */
  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== UPLOAD_HOST) {
      return this.realFetch(input, init);
    }
    const headers = new Headers(init?.headers);
    this.record("upload", url.pathname, headers.get("authorization"));
    const name = url.pathname.slice(1);
    const rec = this.mustGet(name);
    const zip = JSON.parse(dec.decode(init?.body as Uint8Array)) as FakeZip;
    this.record(
      "image.build",
      { dockerConfig: zip.dockerConfig, name },
      zip.baseImage,
      zip.instructions
    );
    const image = `sandbox/${name}:${++this.counter}`;
    this.images.set(
      image,
      new Map(
        zip.files.map(([dest, b64]) => [
          dest,
          new Uint8Array(Buffer.from(b64, "base64")),
        ])
      )
    );
    rec.config = { ...rec.config, image };
    rec.status = "BUILDING";
    return new Response(null, { status: 200 });
  };

  module(): Mod {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const world = this;

    class FakeSandboxInstance {
      readonly config: InstanceConfig;
      constructor(config: InstanceConfig) {
        this.config = config;
        // Mirrors the real SandboxAction.client: with a forced URL, a plain
        // client built from that URL and the instance's own headers.
        Object.defineProperty(this.process, "client", {
          get: (): FakeClient => {
            const cfg = world.unscopedClient
              ? { baseUrl: "https://api.blaxel.ai/v0", headers: {} }
              : { baseUrl: config.forceUrl, headers: config.headers };
            return {
              getConfig: () => cfg,
              interceptors: { request: { _fns: [] } },
            };
          },
        });
        world.instances.push({
          auth: config.headers?.authorization,
          forceUrl: config.forceUrl,
          name: config.metadata.name,
        });
      }
      get rec(): SandboxRec {
        return world.mustGet(this.config.metadata.name);
      }
      get metadata() {
        return this.config.metadata;
      }
      get status() {
        return this.config.status;
      }
      get spec() {
        return this.config.spec;
      }

      fs = {
        ls: async (path: string): Promise<Directory> => {
          const fs = this.rec.fs;
          const n = norm(path);
          if (fs.files.has(n)) {
            throw new ResponseError(400, `${path} is not a directory`);
          }
          const listed = fs.shell().list(n);
          if (!listed) {
            throw new ResponseError(404, `no such file or directory: ${path}`);
          }
          const now = new Date().toUTCString();
          return {
            files: listed
              .filter((e) => e.type === "file")
              .map((e) => ({
                group: "root",
                lastModified: now,
                name: e.name,
                owner: "root",
                path: `${n === "/" ? "" : n}/${e.name}`,
                permissions: "0644",
                size: fs.files.get(`${n === "/" ? "" : n}/${e.name}`)!.length,
              })),
            name: base(n),
            path: n,
            subdirectories: listed
              .filter((e) => e.type === "dir")
              .map((e) => ({
                name: e.name,
                path: `${n === "/" ? "" : n}/${e.name}`,
              })),
          };
        },
        mkdir: async (path: string, _permissions?: string) => {
          this.rec.fs.mkdirp(path);
          return { message: "ok", path };
        },
        readBinary: async (path: string): Promise<Blob> => {
          const data = this.rec.fs.files.get(norm(path));
          if (!data) {
            throw new ResponseError(404, `file not found: ${path}`);
          }
          return new Blob([new Uint8Array(data)]);
        },
        rm: async (path: string, recursive?: boolean) => {
          const err = this.rec.fs
            .shell()
            .remove(path, recursive ?? false, false);
          if (err) {
            throw new ResponseError(err.includes("No such") ? 404 : 400, err);
          }
          this.rec.fs.emit(norm(path), "REMOVE");
          return { message: "ok" };
        },
        watch: (
          path: string,
          callback: (e: WatchEvent) => void | Promise<void>,
          _options?: { withContent: boolean }
        ) => {
          const deep = path.endsWith("/**");
          const w = {
            cb: (e: WatchEvent) => void callback(e),
            deep,
            dir: norm(deep ? path.slice(0, -3) : path),
          };
          const fs = this.rec.fs;
          fs.watchers.add(w);
          return { close: () => fs.watchers.delete(w) };
        },
        writeBinary: async (
          path: string,
          content: Buffer | Blob | File | Uint8Array | string
        ) => {
          let bytes: Uint8Array;
          if (typeof content === "string") {
            throw new TypeError("fake: local-path uploads not modelled");
          } else if (content instanceof Uint8Array) {
            bytes = new Uint8Array(content);
          } else {
            bytes = new Uint8Array(await content.arrayBuffer());
          }
          this.rec.fs.write(path, bytes);
          return { message: "ok", path };
        },
      };

      process = {
        closeStdin: async (_id: string) => {},
        exec: async (req: ExecRequest) => {
          world.record("process.exec", this.rec.name, req);
          const procName = req.name ?? `proc-${++world.counter}`;
          const existing = this.rec.procs.get(procName);
          if (existing && existing.status === "running") {
            throw new ResponseError(400, `process ${procName} already running`);
          }
          const p = this.start(procName, req);
          const withLog = req as ExecRequest & {
            onStdout?: (s: string) => void;
            onStderr?: (s: string) => void;
          };
          let close = () => {};
          if (withLog.onStdout || withLog.onStderr) {
            const l = { err: withLog.onStderr, out: withLog.onStdout };
            p.listeners.add(l);
            close = () => p.listeners.delete(l);
          }
          if (req.waitForCompletion) {
            await p.done;
            return { ...this.response(p), close };
          }
          return { ...this.response(p), close };
        },
        get: async (id: string) => this.response(this.proc(id)),
        kill: async (id: string) => {
          const p = this.proc(id);
          if (p.status === "running") {
            p.status = "killed";
            p.ac.abort();
          }
          return { message: "killed" };
        },
        list: async () =>
          [...this.rec.procs.values()].map((p) => this.response(p)),
        streamLogs: (
          id: string,
          o: {
            onStdout?: (s: string) => void;
            onStderr?: (s: string) => void;
            onError?: (e: Error) => void;
          } = {}
        ) => {
          const p = this.proc(id);
          if (p.stdout) {
            o.onStdout?.(p.stdout);
          }
          if (p.stderr) {
            o.onStderr?.(p.stderr);
          }
          const l = { err: o.onStderr, out: o.onStdout };
          p.listeners.add(l);
          let stop!: () => void;
          const closed = new Promise<void>((r) => {
            stop = r;
          });
          return {
            close: () => {
              p.listeners.delete(l);
              stop();
            },
            wait: () => Promise.race([p.done, closed]),
          };
        },
        wait: async (id: string, _o?: { maxWait?: number }) => {
          const p = this.proc(id);
          await p.done;
          return this.response(p);
        },
        writeStdin: async (id: string, data: string | Uint8Array) => {
          this.proc(id).stdin.push(
            typeof data === "string" ? enc.encode(data) : data
          );
        },
      };

      async fetch(port: number, path?: string, init?: RequestInit) {
        world.record("fetch", this.rec.name, port, path, init);
        return new Response(`port ${port} ${path ?? "/"}`);
      }

      // ---- helpers ----
      proc(id: string): ProcRec {
        const p =
          this.rec.procs.get(id) ??
          [...this.rec.procs.values()].find((x) => x.pid === id);
        if (!p) {
          throw new ResponseError(404, `process ${id} not found`);
        }
        return p;
      }
      response(p: ProcRec): ProcessResponse {
        return {
          command: p.command,
          completedAt: p.completedAt,
          exitCode: p.exitCode,
          logs: p.stdout + p.stderr,
          name: p.name,
          pid: p.pid,
          startedAt: p.startedAt,
          status: p.status,
          stderr: p.stderr,
          stdout: p.stdout,
          workingDir: p.workingDir,
        };
      }
      start(name: string, req: ExecRequest): ProcRec {
        const ac = new AbortController();
        const p: ProcRec = {
          ac,
          command: req.command,
          completedAt: "",
          done: Promise.resolve(),
          exitCode: 0,
          listeners: new Set(),
          name,
          pid: String(++world.counter),
          startedAt: new Date().toUTCString(),
          status: "running",
          stderr: "",
          stdin: [],
          stdout: "",
          workingDir: req.workingDir ?? "/",
        };
        const rec = this.rec;
        rec.procs.set(name, p);
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (req.timeout) {
          timer = setTimeout(() => {
            p.status = "killed";
            ac.abort();
          }, req.timeout * 1000);
        }
        const fs = rec.fs;
        const env: Record<string, string> = {};
        for (const e of rec.config.envs ?? []) {
          env[e.name] = e.value;
        }
        p.done = (async () => {
          await new Promise((r) => setTimeout(r, 0));
          let total = 0;
          for (const c of p.stdin) {
            total += c.length;
          }
          const stdin = new Uint8Array(total);
          let off = 0;
          for (const c of p.stdin) {
            stdin.set(c, off);
            off += c.length;
          }
          const code = await new MiniShell(fs.shell()).run(req.command, {
            cwd: req.workingDir ?? "/",
            env: { ...env, ...req.env },
            signal: ac.signal,
            stderr: (d) => {
              const s = dec.decode(d);
              p.stderr += s;
              for (const l of p.listeners) {
                l.err?.(s);
              }
            },
            stdin,
            stdout: (d) => {
              const s = dec.decode(d);
              p.stdout += s;
              for (const l of p.listeners) {
                l.out?.(s);
              }
            },
          });
          clearTimeout(timer);
          p.exitCode = code;
          if (p.status === "running") {
            p.status = code === 0 ? "completed" : "failed";
          }
          p.completedAt = new Date().toUTCString();
        })();
        return p;
      }
    }

    class FakeImageInstance {
      readonly baseImage: string;
      readonly instructions: string[];
      readonly files: { src: string; dest: string; dir: boolean }[];
      constructor(
        baseImage: string,
        instructions: string[] = [],
        files: { src: string; dest: string; dir: boolean }[] = []
      ) {
        this.baseImage = baseImage;
        this.instructions = instructions;
        this.files = files;
      }
      static fromRegistry(tag: string) {
        return new FakeImageInstance(tag);
      }
      private with(
        line: string,
        file?: { src: string; dest: string; dir: boolean }
      ) {
        return new FakeImageInstance(
          this.baseImage,
          [...this.instructions, line],
          file ? [...this.files, file] : this.files
        );
      }
      runCommands(...c: string[]) {
        let img: FakeImageInstance = this;
        for (const x of c) {
          img = img.with(`RUN ${x}`);
        }
        return img;
      }
      env(v: Record<string, string>) {
        return this.with(`ENV ${JSON.stringify(v)}`);
      }
      label(v: Record<string, string>) {
        return this.with(`LABEL ${JSON.stringify(v)}`);
      }
      workdir(p: string) {
        return this.with(`WORKDIR ${p}`);
      }
      user(u: string) {
        return this.with(`USER ${u}`);
      }
      expose(...ports: number[]) {
        return this.with(`EXPOSE ${ports.join(" ")}`);
      }
      arg(n: string, d?: string) {
        return this.with(`ARG ${n}${d === undefined ? "" : `=${d}`}`);
      }
      addLocalFile(src: string, dest: string, _ctx?: string) {
        return this.with(`COPY ${src} ${dest}`, { dest, dir: false, src });
      }
      addLocalDir(src: string, dest: string, _ctx?: string) {
        return this.with(`COPY ${src} ${dest}`, { dest, dir: true, src });
      }
      // The real builder exposes only `build()`, which authenticates with the
      // process-wide settings. The adapter must never call it.
      async build(): Promise<never> {
        throw new Error("fake: ImageInstance.build() reads global credentials");
      }
      // Credential-free helpers the adapter composes instead (same layout as
      // the real ones: a build dir inside its own `blaxel-image-*` temp dir).
      _prepareForSandbox(_version?: string) {
        return {
          writeTemp: (): string => {
            const dir = join(
              mkdtempSync(join(tmpdir(), "blaxel-image-")),
              "image-fake"
            );
            mkdirSync(dir);
            world.record("image.writeTemp", dir);
            return dir;
          },
        };
      }
      async _createZip(buildDir: string): Promise<Uint8Array> {
        const files: [string, string][] = [];
        for (const f of this.files) {
          if (statSync(f.src).isDirectory()) {
            throw new Error("fake: directory COPY not modelled");
          }
          files.push([f.dest, readFileSync(f.src).toString("base64")]);
        }
        const dockerConfigPath = join(buildDir, ".docker", "config.json");
        const zip: FakeZip = {
          baseImage: this.baseImage,
          dockerConfig: existsSync(dockerConfigPath)
            ? JSON.parse(readFileSync(dockerConfigPath, "utf-8"))
            : undefined,
          files,
          instructions: this.instructions,
        };
        return enc.encode(JSON.stringify(zip));
      }
    }

    // ---- generated control-plane functions ----
    const reply = (
      data: unknown,
      status = 200,
      headers?: Record<string, string>
    ) => ({
      data,
      error: undefined,
      response: new Response(null, { headers, status }),
    });
    const refuse = (
      status: number,
      code: string | number,
      message: string
    ) => ({
      data: undefined,
      error: { code, message },
      response: new Response(null, { status }),
    });
    const api =
      (method: string, handler: (o: ApiOptions) => unknown) =>
      async (o: ApiOptions = {}) => {
        world.apiAuth.push({
          auth: o.client?.getConfig().headers?.authorization,
          method,
        });
        try {
          const out = await handler(o);
          return out && typeof out === "object" && "response" in out
            ? out
            : reply(out);
        } catch (error) {
          if (error instanceof ResponseError) {
            return refuse(error.status, error.status, error.message);
          }
          throw error;
        }
      };
    const sb = (o: ApiOptions): SandboxRec =>
      world.mustGet(o.path!.sandboxName!);
    const uploadReply = (rec: SandboxRec) =>
      reply(world.model(rec), 200, {
        "x-blaxel-upload-url": `https://${UPLOAD_HOST}/${rec.name}?X-Amz-SignedHeaders=host`,
      });
    const previewModel = (rec: SandboxRec, p: PreviewRec) => ({
      metadata: { name: p.name, resourceName: rec.name },
      spec: {
        port: p.port,
        public: p.public,
        url: `https://${p.name}-${rec.name}.us-pdx-1.preview.bl.run`,
      },
    });
    const page = <T>(all: T[], query: ApiOptions["query"]) => {
      const start = Number(query?.cursor ?? 0);
      const size = Math.min(Number(query?.limit ?? 50), world.pageSize);
      const next = start + size < all.length ? String(start + size) : undefined;
      return {
        data: all.slice(start, start + size),
        meta: { hasMore: next !== undefined, nextCursor: next },
      };
    };

    const fake = {
      ImageInstance: FakeImageInstance,
      SandboxInstance: FakeSandboxInstance,
      archiveSandbox: api("archiveSandbox", (o) => {
        const rec = sb(o);
        rec.status = "ARCHIVED";
        return world.model(rec);
      }),
      createSandbox: api("createSandbox", (o) => {
        const body = o.body as SandboxBody;
        world.record("createSandbox", body, o.query);
        const failure = world.createFailures.shift();
        if (failure) {
          return refuse(failure.status, failure.code, "Authorization failed");
        }
        const name = body.metadata?.name;
        const existing = name ? world.sandboxes.get(name) : undefined;
        if (existing && existing.status !== "FAILED") {
          if (o.query?.upload) {
            return uploadReply(existing);
          }
          if (o.query?.createIfNotExist) {
            return world.model(existing);
          }
          throw new ResponseError(409, `sandbox ${name} already exists`);
        }
        const rec = world.spawnRecord({
          envs: body.spec?.runtime?.envs,
          image: o.query?.upload ? undefined : body.spec?.runtime?.image,
          labels: body.metadata?.labels,
          name,
          network: body.spec?.network,
          ttl: body.spec?.runtime?.ttl,
        });
        if (o.query?.upload) {
          rec.status = "UPLOADING";
          return uploadReply(rec);
        }
        if (world.createTimesOutAtEdge) {
          world.createTimesOutAtEdge = false;
          return refuse(504, 504, "Gateway Timeout");
        }
        return world.model(rec);
      }),
      createSandboxPreview: api("createSandboxPreview", (o) => {
        const rec = sb(o);
        const body = o.body as {
          metadata: { name: string };
          spec: { port: number; public: boolean };
        };
        world.record("createSandboxPreview", rec.name, body);
        if (rec.previews.has(body.metadata.name)) {
          throw new ResponseError(409, "preview already exists");
        }
        const p = {
          name: body.metadata.name,
          port: body.spec.port,
          public: body.spec.public,
        };
        rec.previews.set(p.name, p);
        return previewModel(rec, p);
      }),
      createSandboxPreviewToken: api("createSandboxPreviewToken", (o) => {
        const rec = sb(o);
        const p = rec.previews.get(o.path!.previewName!)!;
        const body = o.body as { spec: { expiresAt: string } };
        return {
          metadata: { name: `token-${Date.now()}` },
          spec: {
            expired: false,
            expiresAt: body.spec.expiresAt,
            token: `tok_${rec.name}_${p.port}`,
          },
        };
      }),
      createSnapshot: api("createSnapshot", (o) => {
        const body = o.body as { name?: string; source: { name: string } };
        const rec = world.mustGet(body.source.name);
        const id = `snap-${++world.counter}`;
        const model: SnapshotModel = {
          createdAt: new Date().toISOString(),
          id,
          name: body.name ?? id,
          sandboxName: rec.name,
          status: "READY",
          workspace: "ws",
        };
        world.snapshots.set(id, { fs: rec.fs.clone(), model });
        return model;
      }),
      createVolume: api("createVolume", (o) => {
        const body = o.body as VolumeRec;
        world.volumes.set(body.metadata.name, body);
        return body;
      }),
      // Blaxel's view of the environment (the real one also reads `.env`).
      env: new Proxy(
        {},
        { get: (_t, name) => process.env[String(name)] }
      ) as Record<string, string | undefined>,
      deleteSandbox: api("deleteSandbox", (o) => {
        const rec = sb(o);
        for (const p of rec.procs.values()) {
          p.ac.abort();
        }
        rec.status = "TERMINATED";
        world.sandboxes.delete(rec.name);
        return world.model(rec);
      }),
      deleteSnapshot: api("deleteSnapshot", (o) => {
        world.record("deleteSnapshot", o.path!.snapshotName);
        world.snapshots.delete(o.path!.snapshotName!);
      }),
      deleteVolume: api("deleteVolume", (o) => {
        world.volumes.delete(o.path!.volumeName!);
        return {};
      }),
      forkSandbox: api("forkSandbox", (o) => {
        const rec = sb(o);
        const { targetName } = o.body as { targetName: string };
        world.record("forkSandbox", rec.name, targetName);
        world.spawnRecord(
          { ...rec.config, labels: rec.labels, name: targetName },
          rec.fs.clone()
        );
        return { name: targetName, snapshotId: "", type: "sandbox" };
      }),
      forkSnapshot: api("forkSnapshot", (o) => {
        const snap = world.snapshots.get(o.path!.snapshotName!);
        if (!snap) {
          throw new ResponseError(404, "snapshot not found");
        }
        const body = o.body as { targetName: string };
        world.record("forkSnapshot", snap.model.id, body.targetName, body);
        world.spawnRecord({ name: body.targetName }, snap.fs.clone());
        return { name: body.targetName, snapshotId: snap.model.id };
      }),
      getForcedUrl: () => null,
      getSandbox: api("getSandbox", (o) => {
        const rec = sb(o);
        const model = world.model(rec);
        if (rec.status === "BUILDING") {
          rec.status = "DEPLOYED"; // the next read sees the build done
        }
        return model;
      }),
      getSandboxPreview: api("getSandboxPreview", (o) => {
        const rec = sb(o);
        const p = rec.previews.get(o.path!.previewName!);
        if (!p) {
          throw new ResponseError(404, "preview not found");
        }
        return previewModel(rec, p);
      }),
      getSnapshot: api("getSnapshot", (o) => {
        const snap = world.snapshots.get(o.path!.snapshotName!);
        if (!snap) {
          throw new ResponseError(404, "snapshot not found");
        }
        return snap.model;
      }),
      getVolume: api("getVolume", (o) => {
        const v = world.volumes.get(o.path!.volumeName!);
        if (!v) {
          throw new ResponseError(404, "volume not found");
        }
        return v;
      }),
      initialize: world.initialize,
      listSandboxPreviewTokens: api("listSandboxPreviewTokens", () => []),
      listSandboxPreviews: api("listSandboxPreviews", (o) => {
        const rec = sb(o);
        return [...rec.previews.values()].map((p) => previewModel(rec, p));
      }),
      listSandboxSnapshots: api("listSandboxSnapshots", (o) =>
        [...world.snapshots.values()]
          .filter((s) => s.model.sandboxName === o.path!.sandboxName)
          .map((s) => s.model)
      ),
      listSandboxes: api("listSandboxes", (o) => {
        world.record("listSandboxes", o.query);
        return page(
          [...world.sandboxes.values()].map((r) => world.model(r)),
          o.query
        );
      }),
      listVolumes: api("listVolumes", () => [...world.volumes.values()]),
      restoreSandboxSnapshot: api("restoreSandboxSnapshot", (o) => {
        const snap = world.snapshots.get(o.path!.snapshotId!);
        if (!snap) {
          throw new ResponseError(404, "snapshot not found");
        }
        sb(o).fs = snap.fs.clone();
        return { name: o.path!.sandboxName, snapshotId: snap.model.id };
      }),
      settings: {
        apiVersion: "2026-09-22",
        version: "0.0.0-fake",
        get workspace() {
          return world.ambientWorkspace;
        },
      },
      unarchiveSandbox: api("unarchiveSandbox", (o) => {
        const rec = sb(o);
        rec.status = "DEPLOYED";
        return world.model(rec);
      }),
      updateSandbox: api("updateSandbox", (o) => {
        const body = o.body as SandboxBody;
        if (o.query?.upload) {
          return uploadReply(sb(o)); // 404 when it does not exist yet
        }
        const rec = sb(o);
        world.record("updateSandbox", rec.name, body);
        rec.labels = { ...body.metadata?.labels };
        rec.network = body.spec?.network;
        rec.ttl = body.spec?.runtime?.ttl;
        return world.model(rec);
      }),
    };
    // The real classes carry private fields no fake can satisfy structurally;
    // everything the adapter calls is typed above against the real signatures.
    return fake as unknown as Mod;
  }
}

const world = new World();

vi.mock("@blaxel/core", () => world.module());

beforeEach(() => {
  world.reset();
  // The image build uploads through fetch (to a signed URL, without the key).
  vi.stubGlobal("fetch", world.fetch);
  // No ambient Blaxel credentials: providers without an apiKey use the SDK's
  // own login, the others carry exactly what they were given.
  vi.stubEnv("BL_API_KEY", undefined);
  vi.stubEnv("BL_WORKSPACE", undefined);
  vi.stubEnv("BL_REGION", undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ctx = (idempotencyKey?: string) => ({
  attempt: 1,
  fetch: globalThis.fetch,
  idempotencyKey,
});

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("blaxel adapter (offline, fake SDK)", () => {
  it("declares truthful capabilities", () => {
    const p = blaxel({ apiKey: "k", workspace: "w" });
    expect(p.name).toBe("blaxel");
    expect(p.capabilities).toBe(BLAXEL_CAPS);
    expect(p.flags.perCommandEnvCwd).toBe(true);
    expect(p.flags.previewBrowserAuth).toBe(true);
    expect(p.flags.templateSources).toEqual(["dockerfile", "image"]);
  });

  it("passes the full conformance suite offline", async () => {
    const report = await runConformance(
      blaxel({ apiKey: "k", workspace: "w" }),
      {
        live: true,
        template: {
          source: {
            context: { "hello.txt": "hi from template" },
            dockerfile:
              'FROM node:22-slim\nRUN apt-get update\nENV A=1 B="two words"\nCOPY hello.txt /app/hello.txt\nCMD ["node"]\n',
          },
        },
      }
    );
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    const names = report.checks.map((c) => c.name);
    expect(names).toContain("templates: build, cache hit, boot from template");
    expect(names).toContain("exec: timeoutMs rejects with Timeout");
    expect(names).toContain("fork: clone sees parent files");
    console.info(
      `blaxel offline conformance: ${report.checks.length} checks passed`
    );
    // Every request of the whole suite carried this provider's credentials:
    // nothing went through the SDK's process-wide client or settings.
    expect(world.initialize).not.toHaveBeenCalled();
    expect(world.apiAuth.length).toBeGreaterThan(20);
    expect(world.apiAuth.filter((c) => c.auth !== "Bearer k")).toEqual([]);
    expect(
      world.instances.filter((i) => i.auth !== "Bearer k" || !i.forceUrl)
    ).toEqual([]);
  }, 60_000);

  it("binds credentials to the provider: no initialize(), no process.env", async () => {
    const before = {
      key: process.env.BL_API_KEY,
      ws: process.env.BL_WORKSPACE,
    };
    const p = blaxel({ apiKey: "bl_key", workspace: "acme" });
    expect(await p.verify!(ctx())).toEqual({ account: "acme" });
    expect(world.initialize).not.toHaveBeenCalled();
    expect(process.env.BL_API_KEY).toBe(before.key);
    expect(process.env.BL_WORKSPACE).toBe(before.ws);
    expect(world.callsOf("listSandboxes")[0]?.[0]).toEqual({ limit: 1 });
    expect(world.apiAuth).toEqual([
      { auth: "Bearer bl_key", method: "listSandboxes" },
    ]);
    // The client the adapter built is pinned to the control plane and carries
    // the workspace and API version next to the key.
    expect(world.instances[0]).toEqual({
      auth: "Bearer bl_key",
      forceUrl: "https://api.blaxel.ai/v0",
      name: "sbox-control-plane",
    });
  });

  it("keeps two providers' credentials apart on every call", async () => {
    const a = blaxel({ apiKey: "key-a", workspace: "ws-a" });
    const b = blaxel({ apiKey: "key-b", workspace: "ws-b" });
    const ha = await a.create({ name: "box-a" }, ctx());
    const hb = await b.create({ name: "box-b" }, ctx());
    world.apiAuth = [];
    world.instances = [];
    await Promise.all([
      ha.exposePort!(3000, { private: true }, ctx()),
      hb.exposePort!(3000, {}, ctx()),
      ha.snapshot!({}, ctx()),
      hb.setTimeout!(600_000, ctx()),
      a.connect("box-a", ctx()),
      b.connect("box-b", ctx()),
    ]);
    // Data-plane instances are bound to their sandbox URL and provider key.
    expect(
      world.instances.filter(
        (i) =>
          i.name === "box-b" &&
          (i.auth !== "Bearer key-b" || !i.forceUrl?.endsWith("/box-b"))
      )
    ).toEqual([]);
    expect(world.instances.some((i) => i.name === "box-b")).toBe(true);
    // This fake is one shared account, so A's listing returns both sandboxes;
    // what A gets back is bound to A's key, whoever created it.
    world.instances = [];
    for await (const info of a.list!(undefined, ctx())) {
      expect(info.raw).toBeDefined();
    }
    expect(world.instances.map((i) => i.auth)).toEqual([
      "Bearer key-a",
      "Bearer key-a",
    ]);
    await ha.destroy(ctx());
    const methodsOf = (auth: string) =>
      world.apiAuth.filter((c) => c.auth === auth).map((c) => c.method);
    expect(world.apiAuth.filter((c) => c.auth === undefined)).toEqual([]);
    expect(methodsOf("Bearer key-a")).toEqual(
      expect.arrayContaining([
        "createSandboxPreview",
        "createSandboxPreviewToken",
        "createSnapshot",
        "getSandbox",
        "listSandboxes",
        "deleteSandbox",
      ])
    );
    expect(methodsOf("Bearer key-b")).toEqual(
      expect.arrayContaining(["createSandboxPreview", "updateSandbox"])
    );
    expect(methodsOf("Bearer key-b")).not.toContain("deleteSandbox");
    expect(world.initialize).not.toHaveBeenCalled();
  });

  it("fails closed when the SDK cannot scope a client to the provider", async () => {
    world.unscopedClient = true;
    const p = blaxel({ apiKey: "bl_key", workspace: "acme" });
    await expect(p.verify!(ctx())).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("cannot scope credentials"),
    });
    expect(world.apiAuth).toEqual([]);
  });

  it("needs a workspace with a key, and a key to pick a workspace", async () => {
    await expect(
      blaxel({ apiKey: "bl_key" }).verify!(ctx())
    ).rejects.toMatchObject({ code: "Unauthorized" });
    // No key: the SDK's own login is used as is, never reconfigured.
    await expect(
      blaxel({ workspace: "acme" }).verify!(ctx())
    ).rejects.toMatchObject({ code: "Unauthorized" });
    const late = blaxel({ workspace: "acme" });
    await expect(late.verify!(ctx())).rejects.toMatchObject({
      code: "Unauthorized",
    });
    // Once the process is logged in to that workspace, the same provider
    // works: a failed setup is not remembered.
    world.ambientWorkspace = "acme";
    expect(await late.verify!(ctx())).toEqual({ account: "acme" });
    expect(world.apiAuth).toEqual([
      { auth: undefined, method: "listSandboxes" },
    ]);
    expect(world.initialize).not.toHaveBeenCalled();
  });

  it("reads BL_API_KEY / BL_WORKSPACE once and binds them like options", async () => {
    vi.stubEnv("BL_API_KEY", "env-key");
    vi.stubEnv("BL_WORKSPACE", "env-ws");
    const p = blaxel({});
    expect(await p.verify!(ctx())).toEqual({ account: "env-ws" });
    expect(world.apiAuth).toEqual([
      { auth: "Bearer env-key", method: "listSandboxes" },
    ]);
  });

  it("maps a rich create spec onto the create request", async () => {
    const p = blaxel({ region: "us-pdx-1" });
    const h = await p.create(
      {
        env: { NODE_ENV: "test" },
        lifecycle: {
          idleTimeoutMs: 120_000,
          maxAgeMs: 3_600_000,
          onIdle: "destroy",
        },
        metadata: { team: "a" },
        network: {
          domains: ["api.github.com"],
          inject: [
            {
              domains: ["api.github.com"],
              headers: { Authorization: { name: "gh", value: "Bearer x" } },
            },
          ],
          mode: "allow-list",
        },
        ports: [3000],
        resources: { vcpus: 2 },
        secrets: [{ envVar: "API_KEY", name: "api", value: "s3cret" }],
        template: "my-image:latest",
        volumes: [{ id: "data", mountPath: "/data" }],
      },
      ctx("retry-key")
    );
    const [body, query] = world.callsOf("createSandbox")[0] as [
      SandboxBody,
      Record<string, unknown>,
    ];
    expect(h.id).toBe(await nameFromIdempotencyKey("retry-key"));
    // A derived name returns the sandbox already holding it.
    expect(query).toEqual({ createIfNotExist: true });
    expect(body.metadata).toEqual({ labels: { team: "a" }, name: h.id });
    expect(body.spec).toMatchObject({
      lifecycle: {
        expirationPolicies: [
          { action: "delete", type: "ttl-idle", value: "120s" },
        ],
      },
      region: "us-pdx-1",
      runtime: {
        envs: [
          { name: "NODE_ENV", value: "test" },
          { name: "API_KEY", value: "s3cret" },
        ],
        generation: "mk3",
        image: "my-image:latest",
        memory: 4096,
        ports: [{ protocol: "HTTP", target: 3000 }],
        ttl: "3600s",
      },
      volumes: [{ mountPath: "/data", name: "data", readOnly: false }],
    });
    expect(body.spec?.network).toEqual({
      firewall: { rulesets: ["proxy"] },
      proxy: {
        allowedDomains: ["api.github.com"],
        routing: [
          {
            destinations: ["api.github.com"],
            headers: { Authorization: "{{SECRET:gh}}" },
            secrets: { gh: "Bearer x" },
          },
        ],
      },
    });
  });

  it("derives the same name for a retried create (idempotency)", async () => {
    const p = blaxel({});
    const a = await p.create({}, ctx("same"));
    const b = await p.create({}, ctx("same"));
    expect(a.id).toBe(b.id);
    expect(world.sandboxes.size).toBe(1);
    const [body] = world.callsOf("createSandbox")[0] as [SandboxBody];
    expect(body.spec?.runtime).toMatchObject({
      image: "blaxel/base-image:latest",
      memory: 4096,
    });
  });

  it("creates an explicit name strictly (409 → Conflict)", async () => {
    const p = blaxel({});
    await p.create({ name: "fixed" }, ctx("k1"));
    expect(world.callsOf("createSandbox")[0]?.[1]).toEqual({});
    let code: string | undefined;
    try {
      await p.create({ name: "fixed" }, ctx("k2"));
    } catch (error) {
      code = p.mapError!(error)?.code;
    }
    expect(code).toBe("Conflict");
  });

  it("retries a create the API refused at its credential check for a moment", async () => {
    world.createFailures = [
      { code: "UNAUTHORIZED", status: 403 },
      { code: "AUTHENTICATION_UNAVAILABLE", status: 503 },
    ];
    const p = blaxel({ apiKey: "bl_retry_key", workspace: "acme" });
    const h = await p.create({ name: "flaky" }, ctx());
    expect(h.id).toBe("flaky");
    expect(world.callsOf("createSandbox")).toHaveLength(3);

    // A key the API keeps refusing surfaces as Unauthorized, naming the
    // workspace the provider is bound to and never the key.
    world.createFailures = Array.from({ length: 3 }, () => ({
      code: "UNAUTHORIZED",
      status: 403,
    }));
    let denied: unknown;
    try {
      await p.create({ name: "denied" }, ctx());
    } catch (error) {
      denied = error;
    }
    const mapped = p.mapError!(denied);
    expect(mapped?.code).toBe("Unauthorized");
    expect(mapped?.message).toContain(
      "Authorization failed (Blaxel workspace 'acme')"
    );
    expect(mapped?.message).not.toContain("bl_retry_key");
  }, 15_000);

  it("waits for the record when the edge times out a create (504)", async () => {
    world.createTimesOutAtEdge = true;
    const p = blaxel({});
    const h = await p.create({ name: "slow" }, ctx());
    expect(h.id).toBe("slow");
    expect((await h.getInfo(ctx())).state).toBe("running");
  });

  it("boots fromSnapshot by forking the workspace snapshot", async () => {
    const p = blaxel({});
    const src = await p.create({}, ctx("src"));
    await src.writeFile("/tmp/x.txt", enc.encode("snap"), ctx());
    const snap = await src.snapshot!({ name: "s1" }, ctx());
    expect(snap.includesMemory).toBe(true);
    const child = await p.create(
      { fromSnapshot: snap.id, metadata: { from: "snap" } },
      ctx("child")
    );
    expect(dec.decode(await child.readFile("/tmp/x.txt", ctx()))).toBe("snap");
    expect(world.callsOf("forkSnapshot")).toHaveLength(1);
    expect((await child.getInfo(ctx())).metadata).toEqual({ from: "snap" });
  });

  it("restores a snapshot in place and deletes it", async () => {
    const p = blaxel({});
    const h = await p.create({}, ctx("r"));
    await h.writeFile("/tmp/a", enc.encode("1"), ctx());
    const snap = await h.snapshot!({}, ctx());
    await h.writeFile("/tmp/a", enc.encode("2"), ctx());
    await h.restoreSnapshot!(snap.id, ctx());
    expect(dec.decode(await h.readFile("/tmp/a", ctx()))).toBe("1");
    expect((await h.listSnapshots!(ctx())).map((s) => s.id)).toEqual([snap.id]);
    await h.deleteSnapshot!(snap.id, ctx());
    expect(world.callsOf("deleteSnapshot")).toEqual([[snap.id]]);
  });

  it("returns private previews with a bl_preview_token query token", async () => {
    const p = blaxel({});
    const h = await p.create({}, ctx("pv"));
    const pv = await h.exposePort!(3000, { private: true }, ctx());
    expect(pv.auth).toEqual({
      param: "bl_preview_token",
      token: `tok_${h.id}_3000`,
      type: "query",
    });
    expect(pv.expiresAt).toBeInstanceOf(Date);
    expect(pv.url).toBe(
      `https://sbox-3000-private-${h.id}.us-pdx-1.preview.bl.run`
    );
    const pub = await h.exposePort!(3000, {}, ctx());
    expect(pub.auth).toEqual({ type: "public" });
    // An impossible port is rejected before any request is made.
    const requests = world.apiAuth.length;
    for (const port of [0, 65_536, 80.5]) {
      await expect(
        Promise.resolve().then(() => h.exposePort!(port, {}, ctx()))
      ).rejects.toMatchObject({ code: "Validation" });
    }
    expect(world.apiAuth).toHaveLength(requests);
    // Exposing the same port again reuses the preview.
    await h.exposePort!(3000, {}, ctx());
    expect(world.callsOf("createSandboxPreview")).toHaveLength(2);
    const ports = await h.listPorts!(ctx());
    expect(ports.map((x) => x.auth?.type).toSorted()).toEqual([
      "public",
      "query",
    ]);
    expect(
      ports.find((x) => x.auth?.type === "query")?.expiresAt
    ).toBeInstanceOf(Date);
    const res = await h.proxyFetch!(3000, "/health", undefined, ctx());
    expect(await res.text()).toBe("port 3000 /health");
  });

  it("archives on stop and unarchives on connect or resume", async () => {
    const p = blaxel({});
    const h = await p.create({}, ctx("arch"));
    await h.stop!(ctx());
    expect((await h.getInfo(ctx())).state).toBe("archived");
    const again = await p.connect(h.id, ctx());
    expect((await again.getInfo(ctx())).state).toBe("running");
    // The handle that stopped it knows it is archived and brings it back.
    await again.stop!(ctx());
    await again.resume!(ctx());
    expect((await again.getInfo(ctx())).state).toBe("running");
  });

  it("maps fs.watch events", async () => {
    const p = blaxel({});
    const h = await p.create({}, ctx("w"));
    const events: { type: string; path: string }[] = [];
    const stop = await h.watch!("/tmp", (e) => events.push(e), true, ctx());
    await h.writeFile("/tmp/sub/a.txt", enc.encode("1"), ctx());
    await h.writeFile("/tmp/sub/a.txt", enc.encode("2"), ctx());
    await h.remove!("/tmp/sub/a.txt", false, ctx());
    await stop();
    await h.writeFile("/tmp/after.txt", enc.encode("x"), ctx());
    expect(events).toEqual([
      { path: "/tmp/sub/a.txt", type: "create" },
      { path: "/tmp/sub/a.txt", type: "modify" },
      { path: "/tmp/sub/a.txt", type: "delete" },
    ]);
  });

  it("passes env/cwd/timeout natively to process.exec", async () => {
    const p = blaxel({});
    const h = await p.create({}, ctx("ex"));
    const out: string[] = [];
    for await (const ev of h.exec(
      "echo $X; pwd",
      { cwd: "/tmp", env: { X: "y" }, timeoutMs: 1500 },
      ctx()
    )) {
      if (ev.type === "stdout") {
        out.push(ev.data);
      }
    }
    expect(out.join("")).toBe("y\n/tmp\n");
    const req = world.callsOf("process.exec").at(-1)?.[1] as ExecRequest;
    expect(req).toMatchObject({
      env: { X: "y" },
      timeout: 2,
      waitForCompletion: true,
      workingDir: "/tmp",
    });
  });

  it("updates egress at runtime, keeping the firewall", async () => {
    const p = blaxel({});
    const h = await p.create({ network: { mode: "block-all" } }, ctx("net"));
    await h.setEgressPolicy!(
      { deny: { domains: ["evil.com"] }, mode: "allow-all" },
      ctx()
    );
    const [, upd] = world.callsOf("updateSandbox")[0] as [string, SandboxBody];
    expect(upd.spec?.network).toEqual({
      firewall: { rulesets: ["proxy"] },
      proxy: { forbiddenDomains: ["evil.com"], routing: [] },
    });
    await h.setTimeout!(900_000, ctx());
    const [, ttl] = world.callsOf("updateSandbox")[1] as [string, SandboxBody];
    expect(ttl.spec?.runtime?.ttl).toBe("900s");
    // The update is built from a fresh read, never from the bound instance.
    expect(JSON.stringify(ttl)).not.toContain("forceUrl");
  });

  it("paginates list fully and honors metadata/state/limit filters", async () => {
    const p = blaxel({});
    for (let i = 0; i < 5; i++) {
      await p.create(
        { metadata: { group: i % 2 === 0 ? "even" : "odd" } },
        ctx(`l${i}`)
      );
    }
    const even: string[] = [];
    for await (const info of p.list!({ metadata: { group: "even" } }, ctx())) {
      even.push(info.id);
    }
    expect(even).toHaveLength(3);
    const followed = world
      .callsOf("listSandboxes")
      .filter(([q]) => (q as { cursor?: string }).cursor !== undefined);
    expect(followed.length).toBeGreaterThanOrEqual(2);
    const limited: string[] = [];
    for await (const info of p.list!({ limit: 2 }, ctx())) {
      limited.push(info.id);
    }
    expect(limited).toHaveLength(2);
    const archived: string[] = [];
    for await (const info of p.list!({ state: "archived" }, ctx())) {
      archived.push(info.id);
    }
    expect(archived).toEqual([]);
  });

  it("manages volumes", async () => {
    const p = blaxel({});
    const v = await p.volumes!.create(
      { name: "vol1", region: "us-pdx-1", sizeMB: 1024 },
      ctx()
    );
    expect(v).toMatchObject({ id: "vol1", region: "us-pdx-1", sizeMB: 1024 });
    expect((await p.volumes!.get("vol1", ctx()))?.id).toBe("vol1");
    expect(await p.volumes!.get("nope", ctx())).toBeUndefined();
    const listed: string[] = [];
    for await (const x of p.volumes!.list(ctx())) {
      listed.push(x.id);
    }
    expect(listed).toEqual(["vol1"]);
    await p.volumes!.delete("vol1", ctx());
    const all: string[] = [];
    for await (const x of p.volumes!.list(ctx())) {
      all.push(x.id);
    }
    expect(all).toEqual([]);
  });

  it("builds a registry-image template and finds it by cache key", async () => {
    const p = blaxel({ apiKey: "tpl-key", workspace: "acme" });
    const events: string[] = [];
    const ref = await p.templates!.build(
      {
        cacheKey: "abc123",
        env: { FOO: "bar" },
        name: "sbox-abc123",
        source: {
          image: "ghcr.io/acme/img:1",
          registryAuth: { password: "p", username: "u" },
        },
      },
      { onEvent: (e) => events.push(e.type === "status" ? e.status : e.line) },
      ctx()
    );
    expect(ref.id).toMatch(/^sandbox\/sbox-abc123:/);
    const [opts, baseImage] = world.callsOf("image.build")[0] as [
      { dockerConfig?: unknown; name: string },
      string,
    ];
    expect(baseImage).toBe("ghcr.io/acme/img:1");
    expect(opts.dockerConfig).toEqual({
      auths: { "ghcr.io": { auth: btoa("u:p") } },
    });
    expect(events).toContain("DEPLOYED");
    // The build context went to the signed URL without the provider's key,
    // every API call of the build carried it, and the temp dir is gone.
    expect(world.callsOf("upload")).toEqual([["/sbox-abc123", null]]);
    expect(world.apiAuth.filter((c) => c.auth !== "Bearer tpl-key")).toEqual(
      []
    );
    const [buildDir] = world.callsOf("image.writeTemp")[0] as [string];
    expect(existsSync(join(buildDir, ".."))).toBe(false);
    expect((await p.templates!.lookup("abc123", ctx()))?.id).toBe(ref.id);
    expect((await p.templates!.lookup("sbox-abc123", ctx()))?.id).toBe(ref.id);
    expect(await p.templates!.lookup("missing", ctx())).toBeUndefined();
    const listed: (string | undefined)[] = [];
    for await (const t of p.templates!.list!(ctx())) {
      listed.push(t.cacheKey);
    }
    expect(listed).toEqual(["abc123"]);
  });
});

describe("blaxel pure mapping", () => {
  it("maps every Blaxel status", () => {
    const table: Record<string, string> = {
      ARCHIVED: "archived",
      ARCHIVING: "suspending",
      BUILDING: "creating",
      BUILT: "creating",
      DEACTIVATED: "stopped",
      DEACTIVATING: "suspending",
      DELETING: "destroyed",
      DEPLOYED: "running",
      DEPLOYING: "creating",
      FAILED: "error",
      TERMINATED: "destroyed",
      UNARCHIVING: "creating",
      UPLOADING: "creating",
    };
    for (const [status, state] of Object.entries(table)) {
      expect(mapBlaxelState(status)).toBe(state);
    }
    expect(mapBlaxelState(undefined)).toBe("unknown");
  });

  it("maps errors to the sbox taxonomy", () => {
    const code = (e: unknown) => mapBlaxelError(e)?.code;
    expect(code(new ResponseError(401, "nope"))).toBe("Unauthorized");
    expect(code(new ResponseError(403, "nope"))).toBe("Unauthorized");
    expect(code(new ResponseError(404, "x"))).toBe("NotFound");
    expect(code(new ResponseError(409, "x"))).toBe("Conflict");
    expect(code(new ResponseError(429, "x"))).toBe("QuotaExceeded");
    expect(mapBlaxelError(new ResponseError(429, "x"))?.retryable).toBe(true);
    expect(code({ code: 404, error: "Sandbox not found" })).toBe("NotFound");
    expect(
      code({ code: "QUOTA_EXCEEDED", message: "m", status_code: 400 })
    ).toBe("QuotaExceeded");
    expect(
      code({
        error: { code: "AUTHENTICATION_FAILED", message: "m", status: 401 },
      })
    ).toBe("Unauthorized");
    expect(
      code(
        Object.assign(new Error("c"), { code: "CREATION_TIMEOUT", status: 408 })
      )
    ).toBe("Timeout");
    expect(code(new Error("boom"))).toBe("Provider");
  });

  it("clamps durations to Blaxel minimums", () => {
    expect(blaxelDuration(1000, 300)).toBe("300s");
    expect(blaxelDuration(1500)).toBe("2s");
    expect(toBlaxelLifecycle({ lifecycle: { maxAgeMs: 60_000 } }).ttl).toBe(
      "300s"
    );
    expect(
      toBlaxelLifecycle({ lifecycle: { idleTimeoutMs: 1000, onIdle: "pause" } })
        .lifecycle
    ).toBeUndefined();
    expect(
      toBlaxelLifecycle({
        lifecycle: { idleTimeoutMs: 1000, onIdle: "destroy" },
      }).lifecycle
    ).toEqual({
      expirationPolicies: [
        { action: "delete", type: "ttl-idle", value: "60s" },
      ],
    });
  });

  it("maps egress policies and rejects CIDRs", () => {
    expect(toBlaxelNetwork({ mode: "block-all" }, { firewall: true })).toEqual({
      firewall: { rulesets: ["proxy"] },
      proxy: { forbiddenDomains: ["*"], routing: [] },
    });
    expect(() =>
      toBlaxelNetwork({ cidrs: ["10.0.0.0/8"], mode: "allow-list" })
    ).toThrow(/CIDR/);
    expect(toBlaxelNetwork(undefined)).toBeUndefined();
  });

  it("translates Dockerfiles and rejects multi-stage builds", () => {
    const plan = planDockerfile(
      'FROM python:3.12\nWORKDIR /app\nRUN pip install x\nENTRYPOINT ["python"]\n'
    );
    expect(plan.base).toBe("python:3.12");
    expect(plan.steps).toHaveLength(2);
    expect(plan.skipped).toEqual(['ENTRYPOINT ["python"]']);
    expect(() => planDockerfile("FROM a AS b\nFROM c\n")).toThrow(
      /multi-stage/
    );
  });
});
