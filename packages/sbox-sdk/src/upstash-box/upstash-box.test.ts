/**
 * Offline tests for the Upstash Box adapter. `@upstash/box` is replaced by a
 * fake modeled on the real 0.8 `.d.ts` (method names, option shapes, the
 * `BoxError` class with `statusCode`). Each fake box is backed by the
 * in-memory provider, i.e. MiniShell over an in-memory filesystem, so
 * commands, files and snapshots really run.
 */
import type {
  BoxConfig,
  BoxData,
  BoxGetOptions,
  CodeExecutionOptions,
  EphemeralBox,
  EphemeralBoxConfig,
  EphemeralBoxData,
  ExecSessionHandle,
  ExecSessionOptions,
  FileEntry,
  FileStat,
  ListOptions,
  NetworkPolicy,
  PublicURL,
  PublicURLListItem,
  Snapshot,
} from "@upstash/box";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CallContext, DriverHandle, DriverPty } from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  decodeLabels,
  encodeLabels,
  labelFor,
  mapBoxStatus,
  mapUpstashBoxError,
  matchesMetadata,
  pickSize,
  toAttachHeaders,
  toBoxConfig,
  toEphemeralBoxConfig,
  UPSTASH_EPHEMERAL_BOX_CAPS,
  toCodeLanguage,
  toNetworkPolicy,
  UPSTASH_BOX_CAPS,
  UPSTASH_BOX_SSH_CAPS,
  upstashBox,
} from "./index.js";

// ---------------------------------------------------------------------------
// fake SDK
// ---------------------------------------------------------------------------

class FakeBoxError extends Error {
  readonly statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    // oxlint-disable-next-line unicorn/custom-error-definition -- mirrors the SDK's class name
    this.name = "BoxError";
    this.statusCode = statusCode;
  }
}

const backend = memory({ idPrefix: "boxmem" });
const memCtx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const enc = new TextEncoder();
const dec = new TextDecoder();

interface BoxRecord {
  data: BoxData | EphemeralBoxData;
  mem: DriverHandle;
  env: Record<string, string>;
  network: NetworkPolicy;
  attachHeaders?: Record<string, Record<string, string>>;
  urls: Map<number, PublicURLListItem>;
}

interface SnapRecord extends Snapshot {
  memSnap: string;
  memBox: DriverHandle;
}

interface Call {
  method: string;
  args: unknown;
}

const state = {
  apiKeys: [] as (string | undefined)[],
  boxes: new Map<string, BoxRecord>(),
  calls: [] as Call[],
  /** `Box.fromSnapshot` call indexes (0-based) to fail, and how late. */
  failBoots: [] as number[],
  failDelayMs: 0,
  boots: 0,
  names: new Set<string>(),
  /** Drop the next TTY session's socket without an exit frame. */
  dropNextPty: false,
  seq: 0,
  snapshots: new Map<string, SnapRecord>(),
  reset() {
    this.apiKeys = [];
    this.boxes.clear();
    this.calls = [];
    this.failBoots = [];
    this.failDelayMs = 0;
    this.boots = 0;
    this.names.clear();
    this.dropNextPty = false;
    this.snapshots.clear();
  },
};
const record = (method: string, args: unknown) =>
  state.calls.push({ args, method });
const nextId = (p: string) => `${p}-${(++state.seq).toString(36)}`;

/** Re-throw in-memory errors as the SDK would surface them. */
async function sdk<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SandboxError) {
      throw new FakeBoxError(
        error.code === "NotFound"
          ? `no such file or directory: ${error.message}`
          : error.message,
        error.code === "NotFound" ? 404 : 400
      );
    }
    throw error;
  }
}

function lookup(idOrName: string): BoxRecord {
  const byId = state.boxes.get(idOrName);
  if (byId) {
    return byId;
  }
  for (const r of state.boxes.values()) {
    if (r.data.name === idOrName) {
      return r;
    }
  }
  throw new FakeBoxError(`box ${idOrName} not found`, 404);
}

function requireKey(o: { apiKey?: string } | undefined): void {
  state.apiKeys.push(o?.apiKey);
  if (!o?.apiKey) {
    throw new FakeBoxError(
      "apiKey is required. Pass it in options or set UPSTASH_BOX_API_KEY env var."
    );
  }
  if (o.apiKey === "bad") {
    throw new FakeBoxError("invalid api key", 401);
  }
}

function envMap(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const kv of list ?? []) {
    const i = kv.indexOf("=");
    out[kv.slice(0, i)] = kv.slice(i + 1);
  }
  return out;
}

/** Fake live session: non-TTY runs one command, TTY drives a memory PTY. */
async function openSession(
  r: BoxRecord,
  o: ExecSessionOptions
): Promise<ExecSessionHandle> {
  record("exec.session", { cmd: o.cmd, cwd: o.cwd, env: o.env, tty: o.tty });
  if (!o.cmd && !o.argv?.length) {
    throw new FakeBoxError("exec.session requires cmd or argv");
  }
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((res) => {
    resolveExit = res;
  });
  let done = false;
  const settle = (code: number) => {
    if (!done) {
      done = true;
      resolveExit(code);
    }
  };

  if (o.tty) {
    const pty: DriverPty = await r.mem.createPty!(
      { cwd: o.cwd, env: { ...r.env, ...envMap(o.env) } },
      memCtx()
    );
    void (async () => {
      for await (const chunk of pty.output) {
        o.onStdout?.(chunk);
      }
    })();
    void pty.wait().then((code) => settle(code));
    if (state.dropNextPty) {
      state.dropNextPty = false;
      setTimeout(() => settle(-1), 5);
    }
    return {
      close: () => settle(-1),
      endStdin: () => undefined,
      execId: nextId("exec"),
      kill: () => void pty.kill().then(() => settle(137)),
      pid: 100 + state.seq,
      resize: (rows, cols) => record("session.resize", { cols, rows }),
      terminate: () => void pty.kill(),
      wait: () => exited,
      write: (d) => {
        void pty.write(typeof d === "string" ? enc.encode(d) : d);
      },
    };
  }

  const chunks: Uint8Array[] = [];
  let endStdin!: () => void;
  const stdinEnded = new Promise<void>((res) => {
    endStdin = res;
  });
  const ac = new AbortController();
  void (async () => {
    await Promise.race([stdinEnded, new Promise((res) => setTimeout(res, 20))]);
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const stdin = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      stdin.set(c, off);
      off += c.length;
    }
    let ex: ReturnType<DriverHandle["exec"]>;
    try {
      ex = r.mem.exec(
        o.cmd ?? "",
        { cwd: o.cwd, env: { ...r.env, ...envMap(o.env) }, stdin },
        memCtx()
      );
    } catch {
      // Box gone under the session: the socket drops without an exit frame.
      settle(-1);
      return;
    }
    if (ac.signal.aborted) {
      void ex.kill();
    }
    ac.signal.addEventListener("abort", () => void ex.kill(), { once: true });
    let code = -1;
    for await (const ev of ex) {
      if (ev.type === "stdout") {
        o.onStdout?.(enc.encode(ev.data));
      } else if (ev.type === "stderr") {
        o.onStderr?.(enc.encode(ev.data));
      } else {
        code = ev.exitCode;
      }
    }
    settle(ac.signal.aborted ? 137 : code);
  })();
  return {
    close: () => {
      ac.abort();
      settle(-1);
    },
    endStdin: () => endStdin(),
    execId: nextId("exec"),
    kill: (signal) => {
      record("session.kill", signal);
      ac.abort();
    },
    pid: 100 + state.seq,
    resize: () => undefined,
    terminate: () => ac.abort(),
    wait: () => exited,
    write: (d) => {
      chunks.push(typeof d === "string" ? enc.encode(d) : new Uint8Array(d));
    },
  };
}

class FakeBox {
  readonly id: string;
  readonly size: BoxData["size"];
  readonly keepAlive: boolean;
  readonly #r: BoxRecord;

  constructor(r: BoxRecord) {
    this.#r = r;
    this.id = r.data.id;
    this.size = r.data.size ?? "small";
    this.keepAlive = r.data.keep_alive ?? false;
  }

  readonly exec = {
    code: async (o: CodeExecutionOptions) => {
      record("exec.code", o);
      // Stand-in interpreter: `print(x)` / `console.log(x)` echo x; `raise`
      // and `throw` fail like a real traceback would.
      const out = /^(?:print|console\.log)\((.*)\)$/.exec(o.code.trim());
      const raise = /^(?:raise|throw)\s+(.*)$/.exec(o.code.trim());
      const stdout = out ? `${out[1]}\n` : "";
      const stderr = raise ? `Traceback\n${raise[1]}\n` : "";
      const exitCode = raise ? 1 : 0;
      return {
        exitCode,
        result: exitCode ? stderr : stdout,
        status: exitCode ? ("failed" as const) : ("completed" as const),
        stderr,
        stdout,
      };
    },
    session: (o: ExecSessionOptions) => openSession(this.#r, o),
  };

  readonly files = {
    list: (path?: string): Promise<FileEntry[]> =>
      sdk(async () => {
        const entries = await this.#r.mem.listDir!(path ?? "/", memCtx());
        return entries.map((e) => ({
          is_dir: e.type === "dir",
          mod_time: new Date(0).toISOString(),
          name: e.name,
          path: e.path,
          size: 0,
        }));
      }),
    mkdir: (path: string, o?: { parents?: boolean }) =>
      sdk(() => this.#r.mem.mkdir!(path, o?.parents ?? false, memCtx())),
    read: (path: string, o?: { encoding?: "base64" }) =>
      sdk(async () => {
        const bytes = await this.#r.mem.readFile(path, memCtx());
        return o?.encoding === "base64"
          ? Buffer.from(bytes).toString("base64")
          : dec.decode(bytes);
      }),
    remove: (path: string, o?: { recursive?: boolean }) =>
      sdk(async () => {
        // The real API errors on a missing path; the adapter must swallow it.
        await this.#r.mem.stat!(path, memCtx());
        await this.#r.mem.remove!(path, o?.recursive ?? false, memCtx());
      }),
    rename: (from: string, to: string) =>
      sdk(() => this.#r.mem.rename!(from, to, memCtx())),
    stat: (path: string): Promise<FileStat> =>
      sdk(async () => {
        const s = await this.#r.mem.stat!(path, memCtx());
        return {
          inode: 1,
          mod_time: (s.mtime ?? new Date(0)).toISOString(),
          size: s.size,
          type: s.type === "dir" ? "directory" : "file",
          version: "v1",
        };
      }),
    write: (o: { path: string; content: string; encoding?: "base64" }) =>
      sdk(() =>
        this.#r.mem.writeFile(
          o.path,
          o.encoding === "base64"
            ? new Uint8Array(Buffer.from(o.content, "base64"))
            : enc.encode(o.content),
          memCtx()
        )
      ),
  };

  async _request<T>(method: string, path: string): Promise<T> {
    record("_request", { method, path });
    if (method !== "GET" || path !== `/v2/box/${this.id}`) {
      throw new FakeBoxError(`unexpected ${method} ${path}`, 404);
    }
    const r = lookup(this.id);
    const n = r.network;
    // The API reports the live policy in snake_case.
    const network_policy: BoxData["network_policy"] =
      n.mode === "custom"
        ? {
            allowed_cidrs: n.allowedCidrs,
            allowed_domains: n.allowedDomains,
            denied_cidrs: n.deniedCidrs,
            mode: "custom",
          }
        : { mode: n.mode };
    return { ...r.data, network_policy } as T;
  }

  async getPublicURL(
    port: number,
    o?: { bearerToken?: boolean }
  ): Promise<PublicURL> {
    record("getPublicURL", { o, port });
    const url = `https://${this.id}-${port}.preview.box.test`;
    this.#r.urls.set(port, {
      basic_auth: false,
      bearer_token: !!o?.bearerToken,
      created_at: 0,
      id: `${this.id}-${port}`,
      port,
      url,
    });
    return { port, url, ...(o?.bearerToken ? { token: `tok-${port}` } : {}) };
  }

  async listPublicURLs() {
    return { publicURLs: [...this.#r.urls.values()] };
  }

  async deletePublicURL(port: number) {
    record("deletePublicURL", port);
    this.#r.urls.delete(port);
  }

  async pause() {
    record("pause", this.id);
    await this.#r.mem.pause!(memCtx());
    this.#r.data.status = "paused";
  }

  async resume() {
    record("resume", this.id);
    await this.#r.mem.resume!(memCtx());
    this.#r.data.status = "running";
  }

  async delete() {
    record("delete", this.id);
    if (!state.boxes.has(this.id)) {
      throw new FakeBoxError(`box ${this.id} not found`, 404);
    }
    await this.#r.mem.destroy(memCtx());
    state.boxes.delete(this.id);
    if (this.#r.data.name) {
      state.names.delete(this.#r.data.name);
    }
  }

  async updateNetworkPolicy(policy: NetworkPolicy) {
    record("updateNetworkPolicy", policy);
    this.#r.network = policy;
  }

  async snapshot(o: { name: string }): Promise<Snapshot> {
    record("snapshot", o);
    const ref = await this.#r.mem.snapshot!({ name: o.name }, memCtx());
    const snap: SnapRecord = {
      box_id: this.id,
      created_at: Math.floor(Date.now() / 1000),
      id: nextId("snap"),
      memBox: this.#r.mem,
      memSnap: ref.id,
      name: o.name,
      size_bytes: 1,
      status: "ready",
    };
    state.snapshots.set(snap.id, snap);
    const { memBox: _b, memSnap: _s, ...pub } = snap;
    return pub;
  }

  async listSnapshots(): Promise<Snapshot[]> {
    return [...state.snapshots.values()]
      .filter((s) => s.box_id === this.id)
      .map(({ memBox: _b, memSnap: _s, ...pub }) => pub);
  }

  async deleteSnapshot(id: string) {
    record("deleteSnapshot", id);
    state.snapshots.delete(id);
  }

  static async create(config?: BoxConfig): Promise<FakeBox> {
    requireKey(config);
    record("Box.create", config);
    return FakeBox.make(config ?? {});
  }

  static async fromSnapshot(
    snapshotId: string,
    config?: BoxConfig
  ): Promise<FakeBox> {
    requireKey(config);
    record("Box.fromSnapshot", { config, snapshotId });
    if (state.failBoots.includes(state.boots++)) {
      await new Promise((res) => setTimeout(res, state.failDelayMs));
      throw new FakeBoxError("no capacity", 503);
    }
    const snap = state.snapshots.get(snapshotId);
    if (!snap) {
      throw new FakeBoxError(`snapshot ${snapshotId} not found`, 404);
    }
    return FakeBox.make(config ?? {}, snap);
  }

  static async make(config: BoxConfig, snap?: SnapRecord): Promise<FakeBox> {
    // Names are unique server-side; reserve before any await, like a DB would.
    if (config.name) {
      if (state.names.has(config.name)) {
        throw new FakeBoxError(`box name ${config.name} already in use`, 400);
      }
      state.names.add(config.name);
    }
    if (config.labels && config.labels.length > 5) {
      throw new FakeBoxError("at most 5 labels", 400);
    }
    for (const l of config.labels ?? []) {
      if (!/^[\w.:-]{1,20}$/.test(l)) {
        throw new FakeBoxError(`invalid label ${l}`, 400);
      }
    }
    const mem = await backend.create(
      {
        env: config.env ?? {},
        ...(snap ? { fromSnapshot: snap.memSnap } : {}),
      },
      memCtx()
    );
    const id = nextId("box");
    const now = Math.floor(Date.now() / 1000);
    const r: BoxRecord = {
      ...(config.attachHeaders ? { attachHeaders: config.attachHeaders } : {}),
      data: {
        created_at: now,
        id,
        keep_alive: config.keepAlive ?? false,
        labels: config.labels ?? [],
        ...(config.name ? { name: config.name } : {}),
        runtime: config.runtime ?? "node",
        size: config.size ?? "small",
        status: "running",
        updated_at: now,
      },
      env: config.env ?? {},
      mem,
      network: config.networkPolicy ?? { mode: "allow-all" },
      urls: new Map(),
    };
    state.boxes.set(id, r);
    return new FakeBox(r);
  }

  static async get(idOrName: string, o?: BoxGetOptions): Promise<FakeBox> {
    requireKey(o);
    record("Box.get", idOrName);
    return new FakeBox(lookup(idOrName));
  }

  static async list(o?: ListOptions): Promise<BoxData[]> {
    requireKey(o);
    record("Box.list", o?.label);
    return [...state.boxes.values()]
      .map((r) => ({ ...r.data }))
      .filter((d) => !o?.label || (d.labels ?? []).includes(o.label));
  }

  static async listEnv(o?: { apiKey?: string }) {
    requireKey(o);
    record("Box.listEnv", undefined);
    return {};
  }
}

/** Composition mirrors the real SDK, so unsupported Box methods cannot leak. */
class FakeEphemeralBox implements Pick<
  EphemeralBox,
  | "id"
  | "expiresAt"
  | "delete"
  | "snapshot"
  | "listSnapshots"
  | "deleteSnapshot"
> {
  readonly id: string;
  readonly expiresAt: number;
  readonly exec: {
    session: EphemeralBox["exec"]["session"];
    code: (
      ...args: Parameters<EphemeralBox["exec"]["code"]>
    ) => Promise<
      Pick<
        Awaited<ReturnType<EphemeralBox["exec"]["code"]>>,
        "exitCode" | "stdout" | "stderr" | "status"
      >
    >;
  };
  readonly files: Pick<EphemeralBox["files"], keyof FakeBox["files"]>;
  readonly #box: FakeBox;

  constructor(box: FakeBox, expiresAt: number) {
    this.#box = box;
    this.id = box.id;
    this.expiresAt = expiresAt;
    this.exec = box.exec;
    this.files = box.files;
  }
  delete() {
    return this.#box.delete();
  }
  snapshot(options: Parameters<EphemeralBox["snapshot"]>[0]) {
    return this.#box.snapshot(options);
  }
  listSnapshots() {
    return this.#box.listSnapshots();
  }
  deleteSnapshot(id: string) {
    return this.#box.deleteSnapshot(id);
  }

  static async create(config?: EphemeralBoxConfig): Promise<FakeEphemeralBox> {
    requireKey(config);
    record("EphemeralBox.create", config);
    return FakeEphemeralBox.make(config ?? {});
  }
  static async fromSnapshot(
    snapshotId: string,
    config?: EphemeralBoxConfig
  ): Promise<FakeEphemeralBox> {
    requireKey(config);
    record("EphemeralBox.fromSnapshot", { config, snapshotId });
    const snap = state.snapshots.get(snapshotId);
    if (!snap) throw new FakeBoxError("snapshot not found", 404);
    return FakeEphemeralBox.make(config ?? {}, snap);
  }
  static async make(config: EphemeralBoxConfig, snap?: SnapRecord) {
    const box = await FakeBox.make(config, snap);
    const r = lookup(box.id);
    const expiresAt = Math.floor(Date.now() / 1000) + (config.ttl ?? 259_200);
    r.data = {
      ...r.data,
      ephemeral: true,
      expires_at: expiresAt,
      status: "idle",
    };
    return new FakeEphemeralBox(box, expiresAt);
  }
}

vi.mock("@upstash/box", () => ({
  Box: FakeBox,
  BoxError: FakeBoxError,
  EphemeralBox: FakeEphemeralBox,
}));

const ctx = (over: Partial<CallContext> = {}): CallContext => ({
  attempt: 1,
  fetch: globalThis.fetch,
  ...over,
});

const callsOf = (method: string) =>
  state.calls.filter((c) => c.method === method).map((c) => c.args);

beforeEach(() => state.reset());

// ---------------------------------------------------------------------------
// conformance
// ---------------------------------------------------------------------------

describe("upstash-box adapter (offline conformance)", () => {
  it("passes the shared conformance suite through the fake SDK", async () => {
    const report = await runConformance(upstashBox({ apiKey: "box_test" }), {
      expectedCaps: UPSTASH_BOX_CAPS,
      live: true,
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    const names = report.checks.map((c) => c.name);
    expect(names).toContain("pty: interactive echo + exit code");
    expect(names).toContain("fork: clone sees parent files");
    expect(names).toContain("client: list honors capability and filter");
  }, 60_000);
  it("passes conformance with experimentalSsh enabled", async () => {
    const report = await runConformance(
      upstashBox({ apiKey: "box_test", experimentalSsh: true }),
      { expectedCaps: UPSTASH_BOX_SSH_CAPS, live: true }
    );
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// pure mappers
// ---------------------------------------------------------------------------

describe("upstash-box mapping", () => {
  it("maps box statuses", () => {
    expect(mapBoxStatus("creating")).toBe("creating");
    expect(mapBoxStatus("idle")).toBe("running");
    expect(mapBoxStatus("running")).toBe("running");
    expect(mapBoxStatus("paused")).toBe("paused");
    expect(mapBoxStatus("error")).toBe("error");
    expect(mapBoxStatus("deleted")).toBe("destroyed");
    expect(mapBoxStatus("weird")).toBe("unknown");
  });

  it("maps BoxError status codes to the error taxonomy", () => {
    const code = (status: number | undefined, msg = "boom") =>
      mapUpstashBoxError(new FakeBoxError(msg, status))?.code;
    expect(code(401)).toBe("Unauthorized");
    expect(code(403)).toBe("Unauthorized");
    expect(code(404)).toBe("NotFound");
    expect(code(409)).toBe("Conflict");
    expect(code(429)).toBe("QuotaExceeded");
    expect(code(402)).toBe("QuotaExceeded");
    expect(code(400)).toBe("Validation");
    expect(code(400, "open /x: no such file or directory")).toBe("NotFound");
    expect(code(504)).toBe("Timeout");
    expect(code(503)).toBe("Provider");
    expect(mapUpstashBoxError(new FakeBoxError("x", 503))?.retryable).toBe(
      true
    );
    expect(code(undefined, "Request timeout")).toBe("Timeout");
    expect(code(undefined, "apiKey is required.")).toBe("Unauthorized");
    expect(mapUpstashBoxError(new Error("plain"))).toBeUndefined();
    expect(mapUpstashBoxError("nope")).toBeUndefined();
  });

  it("stores short metadata verbatim and long metadata hashed", () => {
    expect(labelFor("team", "core")).toBe("team:core");
    expect(labelFor("beta", "")).toBe("beta");
    const hashed = labelFor("sbox-conformance", "abcdef123456");
    expect(hashed).toMatch(/^h:[\da-f]{16}$/);
    expect(labelFor("sbox-conformance", "abcdef123456")).toBe(hashed);
    expect(labelFor("sbox-conformance", "other")).not.toBe(hashed);
    // Keys that would be ambiguous are always hashed.
    expect(labelFor("a:b", "c")).toMatch(/^h:/);
    expect(labelFor("h", "0123456789abcdef")).toMatch(/^h:/);
    // Key/value framing is unambiguous.
    expect(labelFor("a", "b\u0000c")).not.toBe(labelFor("a\u0000b", "c"));
    // Keys that collide with Object.prototype stay own entries.
    const proto = decodeLabels(["__proto__:x"]);
    expect(Object.keys(proto)).toEqual(["__proto__"]);
    expect(Object.getOwnPropertyDescriptor(proto, "__proto__")?.value).toBe(
      "x"
    );

    const meta = { "sbox-conformance": "abcdef123456", team: "core" };
    const labels = encodeLabels(meta);
    expect(labels).toEqual([hashed, "team:core"]);
    expect(decodeLabels(labels)).toEqual({ team: "core" });
    expect(decodeLabels(labels, meta)).toEqual(meta);
    expect(decodeLabels(labels, { "sbox-conformance": "wrong" })).toEqual({
      team: "core",
    });
    expect(matchesMetadata(labels, { team: "core" })).toBe(true);
    expect(matchesMetadata(labels, meta)).toBe(true);
    expect(matchesMetadata(labels, { team: "infra" })).toBe(false);
    expect(() =>
      encodeLabels({ a: "1", b: "2", c: "3", d: "4", e: "5", f: "6" })
    ).toThrow(/at most 5 labels/);
  });

  it("picks the smallest fitting size", () => {
    expect(pickSize(undefined)).toBeUndefined();
    expect(pickSize({})).toBeUndefined();
    expect(pickSize({ vcpus: 1 })).toBe("small");
    expect(pickSize({ memoryMB: 6000 })).toBe("medium");
    expect(pickSize({ diskMB: 25 * 1024, vcpus: 2 })).toBe("large");
    expect(() => pickSize({ vcpus: 16 })).toThrow(/largest/);
    expect(() => pickSize({ gpu: "H100" })).toThrow(/GPU/);
  });

  it("maps egress policies", () => {
    expect(toNetworkPolicy({ mode: "allow-all" })).toEqual({
      mode: "allow-all",
    });
    expect(toNetworkPolicy({ mode: "block-all" })).toEqual({
      mode: "deny-all",
    });
    expect(
      toNetworkPolicy({
        cidrs: ["10.0.0.0/8"],
        deny: { cidrs: ["10.1.0.0/16"] },
        domains: ["api.github.com"],
        mode: "allow-list",
      })
    ).toEqual({
      allowedCidrs: ["10.0.0.0/8"],
      allowedDomains: ["api.github.com"],
      deniedCidrs: ["10.1.0.0/16"],
      mode: "custom",
    });
    expect(() =>
      toNetworkPolicy({ deny: { domains: ["x.com"] }, mode: "allow-all" })
    ).toThrow(/allow-list/);
    expect(() =>
      toNetworkPolicy({
        deny: { domains: ["x.com"] },
        domains: ["y.com"],
        mode: "allow-list",
      })
    ).toThrow(/CIDRs only/);
  });

  it("maps egress injection to attachHeaders", () => {
    expect(toAttachHeaders(undefined)).toBeUndefined();
    expect(
      toAttachHeaders({
        inject: [
          {
            domains: ["api.stripe.com", "*.example.com"],
            headers: {
              Authorization: { name: "stripe", value: "Bearer sk" },
              "X-Plain": "v",
            },
          },
        ],
        mode: "allow-all",
      })
    ).toEqual({
      "*.example.com": { Authorization: "Bearer sk", "X-Plain": "v" },
      "api.stripe.com": { Authorization: "Bearer sk", "X-Plain": "v" },
    });
    expect(() =>
      toAttachHeaders({
        inject: [{ domains: ["a.com"], headers: { A: { name: "vaulted" } } }],
        mode: "allow-all",
      })
    ).toThrow(/no secret store/);
  });

  it("builds a create config from a spec", () => {
    expect(
      toBoxConfig(
        {
          env: { A: "1" },
          metadata: { team: "core" },
          name: "worker",
          network: { mode: "block-all" },
          resources: { vcpus: 4 },
          secrets: [
            { name: "TOKEN", value: "s3cret" },
            { envVar: "DB", name: "db", value: "pg://" },
            { mode: "egress", name: "ignored-here", value: "x" },
          ],
          template: "python",
        },
        { keepAlive: true }
      )
    ).toEqual({
      env: { A: "1", DB: "pg://", TOKEN: "s3cret" },
      keepAlive: true,
      labels: ["team:core"],
      name: "worker",
      networkPolicy: { mode: "deny-all" },
      runtime: "python",
      size: "medium",
    });
    expect(toBoxConfig({}, { runtime: "golang", size: "large" })).toEqual({
      runtime: "golang",
      size: "large",
    });
  });

  it("rejects specs Box can't honor", () => {
    const bad = (spec: Parameters<typeof toBoxConfig>[0], re: RegExp) =>
      expect(() => toBoxConfig(spec, {})).toThrow(re);
    bad({ template: "ubuntu:24.04" }, /unknown Upstash Box runtime/);
    bad({ region: "eu-west-1" }, /us-east-1 only/);
    bad({ lifecycle: { maxAgeMs: 1000 } }, /no max-age/);
    bad({ ttlMs: 1000 }, /no max-age/);
    bad({ lifecycle: { onIdle: "destroy" } }, /cannot destroy/);
    bad({ volumes: [{ id: "v", mountPath: "/v" }] }, /volumes/);
    bad({ secrets: [{ name: "vaulted" }] }, /no secret store/);
    bad(
      {
        templateRef: {
          cacheKey: "k",
          id: "tpl",
          provider: "upstash-box",
          raw: null,
        },
      } as Parameters<typeof toBoxConfig>[0],
      /no custom images/
    );
    bad({ lifecycle: { idleTimeoutMs: 1000 } }, /own idle timeout/);
    bad({ lifecycle: { autoResume: false } }, /autoResume/);
    expect(() =>
      toBoxConfig({ lifecycle: { onIdle: "pause" } }, { keepAlive: true })
    ).toThrow(/keep-alive/);
    expect(toBoxConfig({ region: "us-east-1" }, {})).toEqual({});
    expect(toBoxConfig({ lifecycle: { onIdle: "pause" } }, {})).toEqual({});
    // Box's idle pause keeps the disk, which is what "stop" asks for.
    expect(toBoxConfig({ lifecycle: { onIdle: "stop" } }, {})).toEqual({});
  });

  it("maps code languages", () => {
    expect(toCodeLanguage(undefined)).toBe("python");
    expect(toCodeLanguage("Python3")).toBe("python");
    expect(toCodeLanguage("javascript")).toBe("js");
    expect(toCodeLanguage("node")).toBe("js");
    expect(toCodeLanguage("typescript")).toBe("ts");
    expect(() => toCodeLanguage("ruby")).toThrow(/python, js and ts/);
  });
});

// ---------------------------------------------------------------------------
// provider behavior
// ---------------------------------------------------------------------------

describe("upstash-box provider", () => {
  it("passes connection options through to every SDK call", async () => {
    const p = upstashBox({ apiKey: "box_k", baseUrl: "https://box.test" });
    await p.create({}, ctx());
    expect(state.apiKeys.every((k) => k === "box_k")).toBe(true);
    const create = callsOf("Box.create")[0] as BoxConfig;
    expect(create.baseUrl).toBe("https://box.test");
  });

  it("verify fails on a bad key and passes on a good one", async () => {
    await expect(
      Promise.resolve(upstashBox({ apiKey: "bad" }).verify!(ctx()))
    ).rejects.toThrow(/invalid api key/);
    await expect(
      Promise.resolve(upstashBox({ apiKey: "ok" }).verify!(ctx()))
    ).resolves.toBeUndefined();
    expect(callsOf("Box.create")).toEqual([]);
  });

  it("reuses the same box when a create is retried with the same key", async () => {
    const p = upstashBox({ apiKey: "k" });
    const a = await p.create({}, ctx({ idempotencyKey: "retry-1" }));
    const b = await p.create(
      {},
      ctx({ attempt: 2, idempotencyKey: "retry-1" })
    );
    expect(b.id).toBe(a.id);
    expect(callsOf("Box.create")).toHaveLength(1);
    const c = await p.create({}, ctx({ idempotencyKey: "retry-2" }));
    expect(c.id).not.toBe(a.id);
  });

  it("validates a spec before touching the network", async () => {
    const p = upstashBox({ apiKey: "k" });
    await expect(
      Promise.resolve(p.create({ template: "nope" }, ctx()))
    ).rejects.toThrow(/unknown Upstash Box runtime/);
    expect(state.calls).toEqual([]);
  });

  it("getOrCreate finds a box by name, else creates it", async () => {
    const p = upstashBox({ apiKey: "k" });
    const a = await p.getOrCreate!({ name: "agent-1" }, ctx());
    const b = await p.getOrCreate!({ name: "agent-1" }, ctx());
    expect(b.id).toBe(a.id);
    expect(b.name).toBe("agent-1");
    expect(callsOf("Box.create")).toHaveLength(1);
  });

  it("boots from a snapshot", async () => {
    const p = upstashBox({ apiKey: "k" });
    const h = await p.create({}, ctx());
    await h.writeFile("/tmp/x.txt", enc.encode("snap"), ctx());
    const ref = await h.snapshot!({ name: "s1" }, ctx());
    expect(ref).toMatchObject({ includesMemory: false, name: "s1" });
    expect(await h.listSnapshots!(ctx())).toHaveLength(1);
    const child = await p.create({ fromSnapshot: ref.id }, ctx());
    expect(dec.decode(await child.readFile("/tmp/x.txt", ctx()))).toBe("snap");
    await h.deleteSnapshot!(ref.id, ctx());
    expect(await h.listSnapshots!(ctx())).toHaveLength(0);
    await expect(
      Promise.resolve(h.snapshot!({ mode: "memory" }, ctx()))
    ).rejects.toThrow(/filesystem only/);
  });

  it("exposes public and bearer-token previews", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const pub = await h.exposePort!(3000, {}, ctx());
    expect(pub).toEqual({
      auth: { type: "public" },
      port: 3000,
      url: `https://${h.id}-3000.preview.box.test`,
    });
    const priv = await h.exposePort!(3001, { private: true }, ctx());
    expect(priv.auth).toEqual({
      headers: { Authorization: "Bearer tok-3001" },
      type: "header",
    });
    // This handle holds the token, so its private URL is listed with auth.
    expect(await h.listPorts!(ctx())).toEqual([pub, priv]);
    // Re-exposing reuses the token instead of rotating it.
    expect(await h.exposePort!(3001, { private: true }, ctx())).toBe(priv);
    expect(callsOf("getPublicURL")).toHaveLength(2);
    await h.unexposePort!(3000, ctx());
    expect(callsOf("deletePublicURL")).toEqual([3000]);
    expect((await h.listPorts!(ctx())).map((p) => p.port)).toEqual([3001]);
  });

  it("never silently rotates a private URL it doesn't hold the token for", async () => {
    const p = upstashBox({ apiKey: "k" });
    const owner = await p.create({}, ctx());
    await owner.exposePort!(3001, { private: true }, ctx());
    const other = await p.connect(owner.id, ctx());
    // Hidden from the other handle (no token), so ports.fetch would re-expose.
    expect(await other.listPorts!(ctx())).toEqual([]);
    await expect(
      Promise.resolve(other.exposePort!(3001, { private: true }, ctx()))
    ).rejects.toMatchObject({ code: "Conflict" });
    expect(callsOf("getPublicURL")).toHaveLength(1);
    // After an explicit unexpose a new token can be issued.
    await other.unexposePort!(3001, ctx());
    const fresh = await other.exposePort!(3001, { private: true }, ctx());
    expect(fresh.auth?.type).toBe("header");
  });

  it("keeps previews private when the sandbox was created private", async () => {
    const client = createSandboxClient({
      provider: upstashBox({ apiKey: "k" }),
    });
    const priv = await client.create({ previewVisibility: "private" });
    const p = await priv.ports!.expose(3000);
    expect(p.auth?.type).toBe("header");
    expect(callsOf("getPublicURL").at(-1)).toMatchObject({
      o: { bearerToken: true },
    });
    const pub = await client.create({ previewVisibility: "public" });
    expect((await pub.ports!.expose(3000)).auth?.type).toBe("public");
    const plain = await client.create();
    expect((await plain.ports!.expose(3000)).auth?.type).toBe("public");
  });

  it("keeps SSH off unless experimentalSsh is set", async () => {
    const p = upstashBox({ apiKey: "box_key" });
    expect(p.capabilities.ssh).toBe("unsupported");
    const h = await p.create({}, ctx());
    expect(h.createSsh).toBeUndefined();
    const sb = await createSandboxClient({ provider: p }).create();
    expect(sb.ssh).toBeUndefined();
  });

  it("returns SSH credentials for the box when opted in", async () => {
    const p = upstashBox({
      apiKey: "box_key",
      baseUrl: "https://us-east-1.box.upstash.com",
      experimentalSsh: true,
    });
    expect(p.capabilities.ssh).toBe("native");
    const h = await p.create({}, ctx());
    expect(await h.createSsh!(ctx())).toEqual({
      command: `ssh ${h.id}@us-east-1.box.upstash.com`,
      host: "us-east-1.box.upstash.com",
      password: "box_key",
      port: 22,
      privateKey: "",
      user: h.id,
    });
  });

  it("runs stateless code and reports failures", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const out: string[] = [];
    const ok = await h.runCode!(
      "print(42)",
      { language: "python", onStdout: (c) => out.push(c) },
      ctx()
    );
    expect(ok.logs.stdout).toEqual(["42\n"]);
    expect(ok.error).toBeUndefined();
    expect(out).toEqual(["42\n"]);
    const bad = await h.runCode!(
      "raise ValueError: nope",
      { language: "py" },
      ctx()
    );
    expect(bad.error).toMatchObject({ name: "ValueError", value: "nope" });
    expect(callsOf("exec.code").at(-1)).toMatchObject({ lang: "python" });
  });

  it("passes cwd/env natively to live sessions and rejects exec user", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const ex = h.exec("echo $FOO", { cwd: "/tmp", env: { FOO: "bar" } }, ctx());
    let stdout = "";
    for await (const ev of ex) {
      if (ev.type === "stdout") {
        stdout += ev.data;
      }
    }
    expect(stdout).toBe("bar\n");
    expect(callsOf("exec.session").at(-1)).toEqual({
      cmd: "echo $FOO",
      cwd: "/tmp",
      env: ["FOO=bar"],
      tty: undefined,
    });
    expect(() => h.exec("id", { user: "root" }, ctx())).toThrow(/sudo/);
  });

  it("kills a spawned process by id with a bare signal name", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const proc = await h.spawn!("sleep 30", {}, ctx());
    expect((await h.listProcesses!(ctx())).map((p) => p.id)).toEqual([proc.id]);
    await new Promise((r) => setTimeout(r, 30));
    await h.killProcess!(proc.id, "SIGTERM", ctx());
    let exit: number | undefined;
    for await (const ev of proc) {
      if (ev.type === "exit") {
        exit = ev.exitCode;
      }
    }
    expect(exit).toBe(137);
    expect(callsOf("session.kill")).toEqual(["TERM"]);
    expect(await h.listProcesses!(ctx())).toEqual([]);
    await expect(
      Promise.resolve(h.killProcess!("proc-999", undefined, ctx()))
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  it("fails the stream when a session drops without an exit code", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const ex = h.exec("sleep 30", {}, ctx()) as ReturnType<typeof h.exec> & {
      ready: Promise<ExecSessionHandle>;
    };
    (await ex.ready).close();
    await expect(
      (async () => {
        for await (const _ev of ex) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "Provider" });
  });

  it("treats removing a missing path as a no-op and maps missing reads to NotFound", async () => {
    const client = createSandboxClient({
      provider: upstashBox({ apiKey: "k" }),
    });
    const sb = await client.create();
    await expect(sb.files.remove("/tmp/missing")).resolves.toBeUndefined();
    await expect(sb.files.read("/tmp/missing")).rejects.toMatchObject({
      code: "NotFound",
    });
    await sb.destroy();
    // Destroying twice is fine.
    await sb.destroy();
  });

  it("lists with metadata filters, including hashed labels", async () => {
    const p = upstashBox({ apiKey: "k" });
    const long = { "sbox-route-name": "primary-route-1234" };
    const a = await p.create({ metadata: { ...long, team: "core" } }, ctx());
    await p.create({ metadata: { team: "core" } }, ctx());
    const seen: { id: string; metadata: Record<string, string> }[] = [];
    for await (const info of p.list!({ metadata: long }, ctx())) {
      seen.push({ id: info.id, metadata: { ...info.metadata } });
    }
    expect(seen).toEqual([{ id: a.id, metadata: { ...long, team: "core" } }]);
    // The first filter label is sent server-side.
    expect(callsOf("Box.list").at(-1)).toBe(
      labelFor(...Object.entries(long)[0]!)
    );

    const all: string[] = [];
    for await (const info of p.list!({ limit: 1 }, ctx())) {
      all.push(info.id);
    }
    expect(all).toHaveLength(1);

    // getInfo on the creating handle decodes the hashed label.
    expect((await a.getInfo(ctx())).metadata).toEqual({
      ...long,
      team: "core",
    });
  });

  it("applies and rejects egress changes", async () => {
    const h = await upstashBox({ apiKey: "k" }).create(
      {
        network: {
          inject: [{ domains: ["api.x.com"], headers: { A: "b" } }],
          mode: "allow-all",
        },
      },
      ctx()
    );
    expect(state.boxes.get(h.id)?.attachHeaders).toEqual({
      "api.x.com": { A: "b" },
    });
    await h.setEgressPolicy!({ domains: ["x.com"], mode: "allow-list" }, ctx());
    expect(state.boxes.get(h.id)?.network).toEqual({
      allowedDomains: ["x.com"],
      mode: "custom",
    });
    await expect(
      Promise.resolve(
        h.setEgressPolicy!(
          {
            inject: [{ domains: ["a.com"], headers: { A: "b" } }],
            mode: "allow-all",
          },
          ctx()
        )
      )
    ).rejects.toThrow(/at creation only/);
  });

  it("never starts a command whose signal is already aborted", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const ac = new AbortController();
    ac.abort();
    const ex = h.exec("touch /tmp/side-effect", { signal: ac.signal }, ctx());
    await expect(
      (async () => {
        for await (const _ev of ex) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ aborted: true });
    expect(callsOf("exec.session")).toEqual([]);
  });

  it("drops its abort listener once a command finishes", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    const ac = new AbortController();
    const removed = vi.spyOn(ac.signal, "removeEventListener");
    for await (const _ev of h.exec("echo hi", { signal: ac.signal }, ctx())) {
      // drain
    }
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("reports a dropped terminal as an error, a killed one as 137", async () => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    state.dropNextPty = true;
    const dropped = await h.createPty!({}, ctx());
    await expect(dropped.wait()).rejects.toMatchObject({ code: "Provider" });
    const killed = await h.createPty!({}, ctx());
    await killed.kill();
    expect(await killed.wait()).toBe(137);
  });

  it("forks with the source egress policy and cleans up its snapshot", async () => {
    const p = upstashBox({ apiKey: "k" });
    const h = await p.create({ network: { mode: "block-all" } }, ctx());
    const kids = await h.fork!(2, ctx());
    expect(kids).toHaveLength(2);
    for (const call of callsOf("Box.fromSnapshot")) {
      expect(call).toMatchObject({
        config: { networkPolicy: { mode: "deny-all" } },
      });
    }
    expect(callsOf("deleteSnapshot")).toHaveLength(1);
    expect(state.snapshots.size).toBe(0);
  });

  it.each([
    ["fails before the others boot", 0, 0],
    ["fails after the others booted", 2, 30],
  ])("destroys booted children when a fork boot %s", async (_l, idx, delay) => {
    const h = await upstashBox({ apiKey: "k" }).create({}, ctx());
    state.failBoots = [idx];
    state.failDelayMs = delay;
    await expect(Promise.resolve(h.fork!(3, ctx()))).rejects.toMatchObject({
      code: "Provider",
    });
    // Only the parent survives; the snapshot is gone too.
    expect([...state.boxes.keys()]).toEqual([h.id]);
    expect(state.snapshots.size).toBe(0);
  });

  it("refuses to pause or resume keep-alive boxes", async () => {
    const keep = await upstashBox({ apiKey: "k", keepAlive: true }).create(
      {},
      ctx()
    );
    await expect(Promise.resolve(keep.pause!(ctx()))).rejects.toThrow(
      /keep-alive/
    );
    await expect(Promise.resolve(keep.resume!(ctx()))).rejects.toThrow(
      /keep-alive/
    );
    expect(callsOf("pause")).toEqual([]);
  });

  it("converges when two creates race for the same derived name", async () => {
    const p = upstashBox({ apiKey: "k" });
    const [a, b] = await Promise.all([
      p.create({}, ctx({ idempotencyKey: "race" })),
      p.create({}, ctx({ idempotencyKey: "race" })),
    ]);
    expect(a.id).toBe(b.id);
    expect(state.boxes.size).toBe(1);
    const [c, d] = await Promise.all([
      p.getOrCreate!({ name: "shared" }, ctx()),
      p.getOrCreate!({ name: "shared" }, ctx()),
    ]);
    expect(c.id).toBe(d.id);
  });
});

describe("ephemeral Upstash Box", () => {
  const provider = () => upstashBox({ apiKey: "box_test", ephemeral: true });

  it("passes offline conformance with reduced capabilities", async () => {
    const report = await runConformance(provider(), {
      expectedCaps: UPSTASH_EPHEMERAL_BOX_CAPS,
      live: true,
    });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    console.log(
      `Ephemeral offline conformance: ${report.checks.length} checks passed`
    );
  }, 60_000);

  it("maps the rich create spec and returns immediately without readiness polling", async () => {
    const h = await provider().create(
      {
        name: "throwaway",
        template: "python",
        region: "us-east-1",
        resources: { vcpus: 4, memoryMB: 6000 },
        lifecycle: { maxAgeMs: 1501, onIdle: "destroy", autoResume: true },
        env: { A: "b" },
        secrets: [{ name: "TOKEN", value: "secret" }],
        metadata: { team: "sdk" },
        network: {
          mode: "allow-list",
          domains: ["api.example.com"],
          inject: [
            {
              domains: ["api.example.com"],
              headers: { Authorization: "secret" },
            },
          ],
        },
      },
      ctx()
    );
    expect(callsOf("EphemeralBox.create")).toEqual([
      {
        apiKey: "box_test",
        name: "throwaway",
        runtime: "python",
        size: "medium",
        ttl: 2,
        env: { A: "b", TOKEN: "secret" },
        labels: ["team:sdk"],
        networkPolicy: { mode: "custom", allowedDomains: ["api.example.com"] },
        attachHeaders: { "api.example.com": { Authorization: "secret" } },
      },
    ]);
    expect(callsOf("_request")).toEqual([]);
    expect(callsOf("Box.get")).toEqual([]);
    expect(h.raw.expiresAt).toBeGreaterThan(Date.now() / 1000);
    expect((await h.getInfo(ctx())).state).toBe("running");
  });

  it.each([
    [1, 1],
    [1000, 1],
    [1001, 2],
    [259_200_000, 259_200],
    [999_999_999, 259_200],
  ])("maps %i ms to TTL %i seconds", (maxAgeMs, ttl) => {
    expect(toEphemeralBoxConfig({ lifecycle: { maxAgeMs } }, {}).ttl).toBe(ttl);
  });
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid max-age %s",
    (maxAgeMs) => {
      expect(() =>
        toEphemeralBoxConfig({ lifecycle: { maxAgeMs } }, {})
      ).toThrow(/finite and greater/);
    }
  );
  it("accepts onIdle only when it matches what the TTL does", () => {
    // maxAge + destroy is exactly the TTL; pause without maxAge is Box's own idle pause.
    expect(
      toEphemeralBoxConfig(
        { lifecycle: { maxAgeMs: 5000, onIdle: "destroy" } },
        {}
      ).ttl
    ).toBe(5);
    expect(
      toEphemeralBoxConfig({ onIdle: "destroy", ttlMs: 5000 }, {}).ttl
    ).toBe(5);
    expect(
      toEphemeralBoxConfig({ lifecycle: { onIdle: "pause" } }, {})
    ).not.toHaveProperty("ttl");
  });
  it("declares ephemeral lifecycle flags that match the TTL mapping", () => {
    const eph = provider().flags;
    expect(eph.specSupport?.maxAgeMs).toBe("approximate");
    expect(eph.specSupport?.shmMB).toBe("rejected");
    expect(eph.specSupport?.idleTimeoutMs).toBe("rejected");
    expect(eph.limits).toMatchObject({
      maxAgeStepMs: 1000,
      maxLabels: 5,
      minMaxAgeMs: 1000,
    });
    expect(eph.idempotency).toBe("exact");
    const ordinary = upstashBox({ apiKey: "k" }).flags;
    expect(ordinary.specSupport?.maxAgeMs).toBe("rejected");
    expect(ordinary.limits).not.toHaveProperty("maxAgeStepMs");
  });
  it("uses the default TTL and supports the legacy ttlMs alias", () => {
    expect(toEphemeralBoxConfig({}, {})).not.toHaveProperty("ttl");
    expect(toEphemeralBoxConfig({ ttlMs: 4500 }, {}).ttl).toBe(5);
    expect(
      toEphemeralBoxConfig({ ttlMs: 9000, lifecycle: { maxAgeMs: 1000 } }, {})
        .ttl
    ).toBe(1);
  });
  it.each([
    { ports: [3000] },
    { previewVisibility: "private" as const },
    { lifecycle: { onIdle: "destroy" as const } },
    // The TTL deletes the box, so pausing at max age cannot be honored.
    { lifecycle: { maxAgeMs: 1000, onIdle: "pause" as const } },
    { lifecycle: { maxAgeMs: 1000, onIdle: "stop" as const } },
    { onIdle: "pause" as const, ttlMs: 1000 },
    { lifecycle: { idleTimeoutMs: 1000 } },
    { lifecycle: { autoResume: false } },
    { resources: { shmMB: 128 } },
    { resources: { gpu: "H100" } },
    { region: "eu-west-1" },
    { volumes: [{ id: "volume", mountPath: "/mnt" }] },
    { templateRef: { id: "image", provider: "upstash-box", raw: null } },
    { secrets: [{ name: "MISSING" }] },
    { template: "custom-image" },
  ])(
    "rejects unsupported create spec before any API call: %j",
    async (spec) => {
      await expect(provider().create(spec, ctx())).rejects.toMatchObject({
        code: "Validation",
      });
      expect(state.calls).toEqual([]);
    }
  );
  it.each([{ keepAlive: true }, { experimentalSsh: true }])(
    "rejects incompatible options: %j",
    (options) => {
      expect(() =>
        upstashBox({ apiKey: "k", ephemeral: true, ...options })
      ).toThrow(/do not support/);
    }
  );
  it("omits unsupported driver methods on create and connect", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    const connected = await p.connect(h.id, ctx());
    for (const handle of [h, connected]) {
      for (const name of [
        "pause",
        "resume",
        "createPty",
        "createSsh",
        "fork",
        "setEgressPolicy",
        "exposePort",
        "unexposePort",
        "listPorts",
        "setTimeout",
        "getMetrics",
      ]) {
        expect(handle).not.toHaveProperty(name);
      }
      expect(handle.raw).toBeInstanceOf(FakeEphemeralBox);
      expect(handle.raw.expiresAt).toBe(h.raw.expiresAt);
    }
    expect(p.flags.previewModel).toBe("none");
  });
  it("reads changing live status and metadata, including provider auto-pause", async () => {
    const h = await provider().create({ metadata: { team: "sdk" } }, ctx());
    for (const status of [
      "creating",
      "idle",
      "running",
      "paused",
      "error",
      "deleted",
    ] as const) {
      lookup(h.id).data.status = status;
      expect((await h.getInfo(ctx())).state).toBe(mapBoxStatus(status));
    }
    lookup(h.id).data.labels = ["team:changed"];
    expect((await h.getInfo(ctx())).metadata).toEqual({ team: "changed" });
  });
  it("isolates listing by mode before metadata/state/limit filtering", async () => {
    const p = provider();
    const regular = upstashBox({ apiKey: "k" });
    const a = await regular.create({ metadata: { team: "sdk" } }, ctx());
    const b = await p.create({ metadata: { team: "sdk" } }, ctx());
    await p.create({ metadata: { team: "other" } }, ctx());
    const ids = async (
      p: ReturnType<typeof provider> | ReturnType<typeof upstashBox>
    ) => {
      const out: string[] = [];
      for await (const info of p.list!(
        { metadata: { team: "sdk" }, state: "running", limit: 1 },
        ctx()
      ))
        out.push(info.id);
      return out;
    };
    expect(await ids(p)).toEqual([b.id]);
    expect(await ids(regular)).toEqual([a.id]);
    const zero = [];
    for await (const info of p.list!({ limit: 0 }, ctx())) zero.push(info);
    expect(zero).toEqual([]);
  });
  it("rejects connections and name reuse across modes", async () => {
    const p = provider();
    const regular = upstashBox({ apiKey: "k" });
    const a = await regular.create({ name: "persistent" }, ctx());
    const b = await p.create({ name: "ephemeral" }, ctx());
    await expect(p.connect(a.id, ctx())).rejects.toMatchObject({
      code: "Conflict",
    });
    await expect(regular.connect(b.id, ctx())).rejects.toMatchObject({
      code: "Conflict",
    });
    await expect(
      p.getOrCreate!({ name: "persistent" }, ctx())
    ).rejects.toMatchObject({ code: "Conflict" });
    await expect(
      regular.getOrCreate!({ name: "ephemeral" }, ctx())
    ).rejects.toMatchObject({ code: "Conflict" });
    expect(state.boxes.size).toBe(2);
  });
  it("reuses idempotent creates and named boxes without extending the TTL", async () => {
    const p = provider();
    const [a, b] = await Promise.all([
      p.create({}, ctx({ idempotencyKey: "ephemeral-retry" })),
      p.create({}, ctx({ idempotencyKey: "ephemeral-retry" })),
    ]);
    expect(a.id).toBe(b.id);
    expect(a.raw.expiresAt).toBe(b.raw.expiresAt);
    // "exact" idempotency rests on the unique name sent to EphemeralBox.create.
    const created = callsOf("EphemeralBox.create") as { name?: string }[];
    expect(created[0]?.name).toMatch(/^sbox-[\da-f]{16}$/);
    const [c, d] = await Promise.all([
      p.getOrCreate!({ name: "temporary-worker" }, ctx()),
      p.getOrCreate!({ name: "temporary-worker" }, ctx()),
    ]);
    expect(c.id).toBe(d.id);
    expect(state.boxes.size).toBe(2);
  });
  it("boots snapshots through EphemeralBox.fromSnapshot and preserves files", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    await h.writeFile("/tmp/saved", enc.encode("saved"), ctx());
    const snap = await h.snapshot!({ name: "saved" }, ctx());
    const copy = await p.create(
      { fromSnapshot: snap.id, lifecycle: { maxAgeMs: 60_000 } },
      ctx()
    );
    expect(callsOf("EphemeralBox.fromSnapshot")).toEqual([
      {
        snapshotId: snap.id,
        config: { apiKey: "box_test", ttl: 60 },
      },
    ]);
    expect(callsOf("Box.fromSnapshot")).toEqual([]);
    expect(dec.decode(await copy.readFile("/tmp/saved", ctx()))).toBe("saved");
    expect(snap.includesMemory).toBe(false);
    await expect(h.snapshot!({ mode: "memory" }, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
  });
  it("keeps stdout/stderr and nonzero exit codes separate through ephemeral sessions", async () => {
    const h = await provider().create({}, ctx());
    const events = [];
    for await (const ev of h.exec("echo out; echo err >&2; exit 3", {}, ctx()))
      events.push(ev);
    expect(events).toEqual([
      { type: "stdout", data: "out\n" },
      { type: "stderr", data: "err\n" },
      { type: "exit", exitCode: 3 },
    ]);
  });
  it("destroys already-expired boxes idempotently and propagates auth errors", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    await h.destroy(ctx());
    await expect(h.destroy(ctx())).resolves.toBeUndefined();
    await expect(p.connect(h.id, ctx())).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      upstashBox({ apiKey: "bad", ephemeral: true }).create({}, ctx())
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});
