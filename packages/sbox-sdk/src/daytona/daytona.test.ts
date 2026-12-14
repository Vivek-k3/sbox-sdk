/**
 * Offline tests for the Daytona adapter. `@daytona/sdk` (root + `/v0`) is
 * replaced by a fake whose method names and argument shapes follow the real
 * v0 `.d.ts` (each fake is typed with `Pick<RealClass, ...>`), and whose exec
 * runs real shell semantics through `MiniShell` over an in-memory filesystem.
 * The shared conformance suite then runs end-to-end through the adapter.
 */
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  CreateSandboxFromImageParams,
  CreateSandboxFromSnapshotParams,
  CreateSnapshotParams,
  FileSystem,
  ListSandboxesQuery,
  Process,
  PtyCreateOptions,
  PtyConnectOptions,
  Sandbox as DaytonaSandbox,
  SandboxState as DaytonaState,
  Snapshot,
} from "@daytona/sdk/v0";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { MiniShell } from "../memory/shell.js";
import type { ShellFs, ShellIo } from "../memory/shell.js";
import {
  DAYTONA_CAPS,
  daytona,
  egressToDaytona,
  mapDaytonaError,
  mapDaytonaState,
  nameFromIdempotencyKey,
  parseSshCommand,
  sessionKillCommand,
} from "./index.js";

// ---------------------------------------------------------------------------
// in-memory filesystem (shared by the fake fs API and the shell)
// ---------------------------------------------------------------------------

const norm = (p: string): string => {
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
};
const parent = (p: string): string => {
  const n = norm(p);
  return n.slice(0, n.lastIndexOf("/")) || "/";
};

class MemFs implements ShellFs {
  files = new Map<string, Uint8Array>();
  dirs = new Set(["/", "/tmp", "/home", "/home/daytona"]);
  clone(): MemFs {
    const c = new MemFs();
    c.files = new Map(this.files);
    c.dirs = new Set(this.dirs);
    return c;
  }
  #mkdirs(p: string): void {
    let cur = norm(p);
    while (!this.dirs.has(cur)) {
      this.dirs.add(cur);
      cur = parent(cur);
    }
  }
  read(path: string): Uint8Array | null {
    return this.files.get(norm(path)) ?? null;
  }
  write(path: string, data: Uint8Array): void {
    this.#mkdirs(parent(path));
    this.files.set(norm(path), data);
  }
  list(dir: string): { name: string; type: "file" | "dir" }[] | null {
    const d = norm(dir);
    if (!this.dirs.has(d)) {
      return null;
    }
    const out: { name: string; type: "file" | "dir" }[] = [];
    for (const x of this.dirs) {
      if (x !== d && parent(x) === d) {
        out.push({ name: x.slice(x.lastIndexOf("/") + 1), type: "dir" });
      }
    }
    for (const f of this.files.keys()) {
      if (parent(f) === d) {
        out.push({ name: f.slice(f.lastIndexOf("/") + 1), type: "file" });
      }
    }
    return out;
  }
  mkdir(path: string, recursive: boolean): string | null {
    if (!recursive && !this.dirs.has(parent(path))) {
      return `mkdir: ${path}: No such file or directory`;
    }
    this.#mkdirs(path);
    return null;
  }
  remove(path: string, recursive: boolean, force: boolean): string | null {
    const p = norm(path);
    if (this.files.delete(p)) {
      return null;
    }
    if (this.dirs.has(p)) {
      if (!recursive) {
        return `rm: ${path}: is a directory`;
      }
      for (const d of [...this.dirs]) {
        if (d === p || d.startsWith(`${p}/`)) {
          this.dirs.delete(d);
        }
      }
      for (const f of [...this.files.keys()]) {
        if (f.startsWith(`${p}/`)) {
          this.files.delete(f);
        }
      }
      return null;
    }
    return force ? null : `rm: ${path}: No such file or directory`;
  }
  rename(from: string, to: string): string | null {
    const data = this.files.get(norm(from));
    if (!data) {
      return `mv: ${from}: No such file or directory`;
    }
    this.files.delete(norm(from));
    this.write(to, data);
    return null;
  }
  stat(path: string): { type: "file" | "dir"; size: number } | null {
    const p = norm(path);
    if (this.dirs.has(p)) {
      return { size: 0, type: "dir" };
    }
    const f = this.files.get(p);
    return f ? { size: f.length, type: "file" } : null;
  }
  isDir(path: string): boolean {
    return this.dirs.has(norm(path));
  }
}

// ---------------------------------------------------------------------------
// fake @daytona/sdk v0
// ---------------------------------------------------------------------------

class FakeDaytonaError extends Error {
  statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "FakeDaytonaError";
    this.statusCode = statusCode;
  }
}
const notFound = (what: string) =>
  new FakeDaytonaError(`${what} not found`, 404);
const dec = new TextDecoder();
const enc = new TextEncoder();

interface FakeCmd {
  id: string;
  command: string;
  exitCode?: number;
  out: { stream: "stdout" | "stderr"; data: string }[];
  listeners: Set<(s: "stdout" | "stderr", d: string) => void>;
  done: Promise<void>;
  ac: AbortController;
}

class FakeProcess implements Pick<
  Process,
  | "createSession"
  | "executeCommand"
  | "executeSessionCommand"
  | "getSessionCommand"
  | "getSessionCommandLogs"
  | "sendSessionCommandInput"
  | "deleteSession"
  | "getSession"
  | "listSessions"
  | "createPty"
  | "connectPty"
  | "codeRun"
> {
  sessions = new Map<string, FakeCmd[]>();
  ptys = new Map<string, ReturnType<FakeProcess["makePty"]>>();
  readonly sb: FakeSandbox;
  constructor(sb: FakeSandbox) {
    this.sb = sb;
  }

  async createSession(sessionId: string): Promise<void> {
    if (this.createDelayMs) {
      await new Promise((r) => setTimeout(r, this.createDelayMs));
    }
    if (this.sessions.has(sessionId)) {
      throw new FakeDaytonaError("session exists", 409);
    }
    this.sessions.set(sessionId, []);
  }
  async executeSessionCommand(
    sessionId: string,
    req: Parameters<Process["executeSessionCommand"]>[1]
  ): ReturnType<Process["executeSessionCommand"]> {
    if (this.executeDelayMs) {
      await new Promise((r) => setTimeout(r, this.executeDelayMs));
    }
    const cmds = this.sessions.get(sessionId);
    if (!cmds) {
      throw notFound("session");
    }
    this.sb.assertStarted();
    this.executed.push(req.command);
    const ac = new AbortController();
    const cmd: FakeCmd = {
      ac,
      command: req.command,
      done: Promise.resolve(),
      id: `cmd-${cmds.length + 1}`,
      listeners: new Set(),
      out: [],
    };
    const emit = (stream: "stdout" | "stderr") => (d: Uint8Array) => {
      const data = dec.decode(d);
      cmd.out.push({ data, stream });
      for (const l of cmd.listeners) {
        l(stream, data);
      }
    };
    cmd.done = new MiniShell(this.sb.store)
      .run(req.command, {
        cwd: "/home/daytona",
        env: { ...this.sb.env },
        signal: ac.signal,
        stderr: emit("stderr"),
        stdin: new Uint8Array(),
        stdout: emit("stdout"),
      })
      .then((code) => {
        cmd.exitCode = ac.signal.aborted ? 137 : code;
      });
    cmds.push(cmd);
    if (req.runAsync) {
      return { cmdId: cmd.id };
    }
    await cmd.done;
    return { cmdId: cmd.id, exitCode: cmd.exitCode };
  }
  #cmd(sessionId: string, commandId: string): FakeCmd {
    const c = this.sessions.get(sessionId)?.find((x) => x.id === commandId);
    if (!c) {
      throw notFound("command");
    }
    return c;
  }
  async getSessionCommand(sessionId: string, commandId: string) {
    const c = this.#cmd(sessionId, commandId);
    return { command: c.command, exitCode: c.exitCode, id: c.id };
  }
  getSessionCommandLogs(
    sessionId: string,
    commandId: string
  ): Promise<{ output?: string; stdout?: string; stderr?: string }>;
  getSessionCommandLogs(
    sessionId: string,
    commandId: string,
    onStdout: (chunk: string) => void,
    onStderr: (chunk: string) => void
  ): Promise<void>;
  async getSessionCommandLogs(
    sessionId: string,
    commandId: string,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void
  ): Promise<{ stdout?: string; stderr?: string } | void> {
    const c = this.#cmd(sessionId, commandId);
    if (!onStdout || !onStderr) {
      await c.done;
      const join = (s: string) =>
        c.out
          .filter((o) => o.stream === s)
          .map((o) => o.data)
          .join("");
      return { stderr: join("stderr"), stdout: join("stdout") };
    }
    for (const o of c.out) {
      (o.stream === "stdout" ? onStdout : onStderr)(o.data);
    }
    const l = (s: "stdout" | "stderr", d: string) =>
      (s === "stdout" ? onStdout : onStderr)(d);
    c.listeners.add(l);
    await c.done;
    c.listeners.delete(l);
  }
  async sendSessionCommandInput(): Promise<void> {
    /* the fake shell has no live stdin */
  }
  /**
   * One-shot exec. The only command the adapter sends is its session-kill
   * command, `sh -c '<script>'`. The fake does not run the script (the
   * "real shells" tests below do); it unwraps it, finds the session by id and
   * models the escalation: the requested signal, then KILL if the commands
   * ignore TERM. With `ignoreTerm` the commands shrug off TERM the way a
   * `trap "" TERM` process does.
   */
  signals: { sessionId: string; signal: string }[] = [];
  /** The scripts inside the `sh -c` wrapper. */
  scripts: string[] = [];
  /** The raw one-shot commands. */
  rawCommands: string[] = [];
  ignoreTerm = false;
  killExecFails = false;
  /** Make `deleteSession` fail with this error. */
  deleteError: Error | undefined;
  /** Delay `createSession`, to land a kill before the command is started. */
  createDelayMs = 0;
  /** Delay `executeSessionCommand`, to make a start slower than the kill's wait. */
  executeDelayMs = 0;
  /** Commands passed to `executeSessionCommand`. */
  executed: string[] = [];
  async executeCommand(command: string): ReturnType<Process["executeCommand"]> {
    this.rawCommands.push(command);
    const wrapped = /^sh -c '([\s\S]*)'$/.exec(command);
    const script = wrapped?.[1]?.replaceAll(`'\\''`, "'") ?? "";
    const sessionId = /sid='([^']+)'/.exec(script)?.[1];
    const signal = /sig='([A-Z0-9]+)'/.exec(script)?.[1];
    if (!sessionId || !signal) {
      throw new FakeDaytonaError(`unexpected one-shot exec: ${command}`, 400);
    }
    this.scripts.push(script);
    if (this.killExecFails) {
      throw new FakeDaytonaError("exec failed", 500);
    }
    const running = this.sessions.get(sessionId) ?? [];
    this.signals.push({ sessionId, signal });
    if (this.ignoreTerm && signal !== "KILL") {
      this.signals.push({ sessionId, signal: "KILL" });
    }
    for (const c of running) {
      c.ac.abort();
    }
    if (running.length === 0) {
      return {
        exitCode: 0,
        result: `sbox-kill: no process holds session ${sessionId}\n`,
      };
    }
    if (this.dropOnSignal) {
      // The command ended on the signal and its handle dropped the session.
      this.sessions.delete(sessionId);
    }
    return { exitCode: 0, result: `sbox-kill: ${signal} pgs=1 \n` };
  }
  /** Delete the session as the signal lands (the handle's own cleanup). */
  dropOnSignal = false;
  deleted: string[] = [];
  async deleteSession(sessionId: string): Promise<void> {
    if (this.deleteError) {
      throw this.deleteError;
    }
    const cmds = this.sessions.get(sessionId);
    if (!cmds) {
      throw notFound("session");
    }
    this.deleted.push(sessionId);
    this.sessions.delete(sessionId);
    this.deletedStillRunning.push(
      ...cmds.filter((c) => !c.ac.signal.aborted).map((c) => c.id)
    );
  }
  /** Commands still running when their session was deleted (leaked). */
  deletedStillRunning: string[] = [];
  async getSession(sessionId: string) {
    const cmds = this.sessions.get(sessionId);
    if (!cmds) {
      throw notFound("session");
    }
    return {
      commands: cmds.map((c) => ({
        command: c.command,
        exitCode: c.exitCode,
        id: c.id,
      })),
      sessionId,
    };
  }
  async listSessions() {
    return Promise.all(
      [...this.sessions.keys()].map((id) => this.getSession(id))
    );
  }
  makePty(id: string, onData: (d: Uint8Array) => void, cwd = "/") {
    const shell = new MiniShell(this.sb.store);
    const sink = { onData };
    let line = "";
    let chain = Promise.resolve();
    let resolveExit!: (r: { exitCode?: number }) => void;
    const exited = new Promise<{ exitCode?: number }>((r) => {
      resolveExit = r;
    });
    const io: ShellIo = {
      cwd,
      env: { ...this.sb.env },
      signal: new AbortController().signal,
      stderr: (d) => sink.onData(d),
      stdin: new Uint8Array(),
      stdout: (d) => sink.onData(d),
    };
    const runLine = async (cmd: string): Promise<void> => {
      const m = /^\s*exit\s*(\d*)/.exec(cmd);
      if (m) {
        resolveExit({ exitCode: Number(m[1] || 0) });
      } else {
        await shell.run(cmd, io);
      }
    };
    return {
      async connectPty(next: (d: Uint8Array) => void) {
        sink.onData = next;
      },
      disconnect: async () => {},
      exited,
      kill: async () => resolveExit({ exitCode: 137 }),
      resize: async (cols: number, rows: number) => ({
        active: true,
        cols,
        createdAt: "",
        cwd,
        envs: {},
        id,
        lazyStart: false,
        rows,
      }),
      sendInput: async (data: string | Uint8Array) => {
        const text = typeof data === "string" ? data : dec.decode(data);
        sink.onData(enc.encode(text));
        const parts = (line + text).split("\n");
        line = parts.pop() ?? "";
        for (const cmd of parts) {
          chain = chain.then(() => runLine(cmd));
        }
        await chain;
      },
      sessionId: id,
      wait: () => exited,
      waitForConnection: async () => {},
    };
  }
  async createPty(options?: PtyCreateOptions & PtyConnectOptions) {
    if (!options) {
      throw new FakeDaytonaError("options required", 400);
    }
    const p = this.makePty(options.id, options.onData, options.cwd);
    this.ptys.set(options.id, p);
    return p as never;
  }
  async connectPty(sessionId: string, options?: PtyConnectOptions) {
    const p = this.ptys.get(sessionId);
    if (!p || !options) {
      throw notFound("pty");
    }
    await p.connectPty(options.onData);
    return p as never;
  }
  async codeRun(code: string) {
    return {
      artifacts: { charts: [{ png: "iVBOR", title: "chart" }], stdout: code },
      exitCode: 0,
      result: `ran:${code}`,
    };
  }
}

class FakeFs implements Pick<
  FileSystem,
  | "createFolder"
  | "deleteFile"
  | "downloadFile"
  | "getFileDetails"
  | "listFiles"
  | "moveFiles"
  | "uploadFile"
  | "uploadFileStream"
> {
  readonly sb: FakeSandbox;
  constructor(sb: FakeSandbox) {
    this.sb = sb;
  }
  async createFolder(path: string, mode: string): Promise<void> {
    expect(mode).toMatch(/^[0-7]{3}$/);
    this.sb.store.mkdir(path, true);
  }
  async deleteFile(path: string, recursive?: boolean): Promise<void> {
    const err = this.sb.store.remove(path, !!recursive, false);
    if (err) {
      throw notFound(path);
    }
  }
  downloadFile(remotePath: string, timeout?: number): Promise<Buffer>;
  downloadFile(
    remotePath: string,
    localPath: string,
    timeout?: number
  ): Promise<void>;
  async downloadFile(remotePath: string): Promise<Buffer | void> {
    const data = this.sb.store.read(remotePath);
    if (!data) {
      throw new FakeDaytonaError(`File not found: ${remotePath}`, 404);
    }
    return Buffer.from(data);
  }
  async getFileDetails(path: string) {
    const s = this.sb.store.stat(path);
    if (!s) {
      throw notFound(path);
    }
    return this.#info(path, s);
  }
  #info(path: string, s: { type: "file" | "dir"; size: number }) {
    return {
      group: "daytona",
      isDir: s.type === "dir",
      modTime: new Date(0).toISOString(),
      modifiedAt: "",
      mode: "",
      name: path.slice(path.lastIndexOf("/") + 1),
      owner: "daytona",
      permissions: "",
      size: s.size,
    };
  }
  async listFiles(path: string) {
    const entries = this.sb.store.list(path);
    if (!entries) {
      throw notFound(path);
    }
    return entries.map((e) =>
      this.#info(
        `${norm(path)}/${e.name}`,
        this.sb.store.stat(`${path}/${e.name}`)!
      )
    );
  }
  async moveFiles(source: string, destination: string): Promise<void> {
    if (this.sb.store.rename(source, destination)) {
      throw notFound(source);
    }
  }
  async uploadFile(file: Buffer | string, remotePath: string): Promise<void> {
    if (typeof file === "string") {
      throw new FakeDaytonaError("local paths unsupported in fake", 400);
    }
    this.sb.store.write(remotePath, new Uint8Array(file));
  }
  async uploadFileStream(
    source: Parameters<FileSystem["uploadFileStream"]>[0],
    remotePath: string
  ): Promise<void> {
    if (source instanceof ReadableStream) {
      this.sb.store.write(
        remotePath,
        new Uint8Array(await new Response(source).arrayBuffer())
      );
    } else if (source instanceof Uint8Array) {
      this.sb.store.write(remotePath, new Uint8Array(source));
    } else {
      throw new FakeDaytonaError("unsupported upload source", 400);
    }
  }
}

type SandboxShape = Pick<
  DaytonaSandbox,
  | "id"
  | "name"
  | "labels"
  | "public"
  | "createdAt"
  | "refreshData"
  | "delete"
  | "stop"
  | "pause"
  | "start"
  | "setTtl"
  | "getPreviewLink"
  | "getSignedPreviewUrl"
  | "updateNetworkSettings"
  | "createSshAccess"
  | "getMetricsLatest"
  | "createSnapshot"
  | "fork"
>;

class FakeSandbox implements SandboxShape {
  id: string;
  name: string;
  labels: Record<string, string>;
  public = false;
  createdAt = new Date().toISOString();
  state: DaytonaState = "started";
  /** In-memory disk behind both the shell and the SDK-facing `fs` API. */
  store = new MemFs();
  env: Record<string, string>;
  ttl?: number;
  network?: Parameters<DaytonaSandbox["updateNetworkSettings"]>[0];
  readonly process = new FakeProcess(this);
  readonly fs = new FakeFs(this);
  readonly codeInterpreter = {
    createContext: async (cwd?: string) => ({
      active: true,
      createdAt: "",
      cwd: cwd ?? "/home/daytona",
      id: `ctx-${++this.ctxCounter}`,
      language: "python",
    }),
    runCode: async (
      code: string,
      o?: { onStdout?: (m: { output: string }) => void }
    ) => {
      o?.onStdout?.({ output: `kernel:${code}` });
      return { stderr: "", stdout: `kernel:${code}` };
    },
  };
  ctxCounter = 0;
  readonly world: FakeWorld;
  readonly params:
    | CreateSandboxFromImageParams
    | CreateSandboxFromSnapshotParams;
  constructor(
    world: FakeWorld,
    params: CreateSandboxFromImageParams | CreateSandboxFromSnapshotParams
  ) {
    this.world = world;
    this.params = params;
    this.id = `sb-${++world.counter}`;
    this.name = params.name ?? this.id;
    this.labels = { ...params.labels };
    this.env = { ...params.envVars };
  }
  assertStarted(): void {
    if (this.state !== "started") {
      throw new FakeDaytonaError(`sandbox is ${this.state}`, 409);
    }
  }
  async refreshData(): Promise<void> {
    if (!this.world.sandboxes.has(this.id)) {
      throw notFound("sandbox");
    }
  }
  async delete(): Promise<void> {
    this.state = "destroyed";
    this.world.sandboxes.delete(this.id);
  }
  async stop(): Promise<void> {
    this.state = "stopped";
  }
  async pause(): Promise<void> {
    this.state = "paused";
  }
  async start(): Promise<void> {
    this.state = "started";
  }
  async setTtl(ttlMinutes: number): Promise<void> {
    this.ttl = ttlMinutes;
  }
  async getPreviewLink(port: number) {
    return {
      sandboxId: this.id,
      token: "ptok",
      url: `https://${port}-${this.id}.proxy.daytona.works`,
    };
  }
  async getSignedPreviewUrl(port: number, expiresInSeconds?: number) {
    expect(expiresInSeconds).toBeGreaterThan(0);
    return {
      port,
      sandboxId: this.id,
      token: "stok",
      url: `https://${port}-stok.proxy.daytona.works`,
    };
  }
  async updateNetworkSettings(
    s: Parameters<DaytonaSandbox["updateNetworkSettings"]>[0]
  ): Promise<void> {
    if (
      s.networkBlockAll === undefined &&
      s.networkAllowList === undefined &&
      s.domainAllowList === undefined
    ) {
      throw new FakeDaytonaError("at least one setting required", 400);
    }
    this.network = s;
  }
  async createSshAccess(expiresInMinutes?: number) {
    return {
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + (expiresInMinutes ?? 60) * 60_000),
      id: "ssh1",
      sandboxId: this.id,
      sshCommand: "ssh sshtok@ssh.app.daytona.io",
      token: "sshtok",
      updatedAt: new Date(),
    };
  }
  async getMetricsLatest() {
    return {
      cpuCount: 1,
      cpuUsedPct: 12.5,
      diskTotal: 10 * 1_048_576,
      diskUsed: 1_048_576,
      memCache: 0,
      memTotal: 1024 * 1_048_576,
      memUsed: 256 * 1_048_576,
      timestamp: new Date(),
    };
  }
  async createSnapshot(name: string): Promise<void> {
    this.world.addSnapshot(name, this.store.clone(), this.id);
  }
  async fork(): Promise<DaytonaSandbox> {
    const child = new FakeSandbox(this.world, { labels: this.labels });
    child.store = this.store.clone();
    this.world.sandboxes.set(child.id, child);
    return child.asSdk();
  }
  /** The SDK-facing view (the real class has private members a fake can't implement). */
  asSdk(): DaytonaSandbox {
    return this as unknown as DaytonaSandbox;
  }
}

interface FakeSnapshotRec {
  snap: Snapshot;
  files?: MemFs;
}

class FakeWorld {
  counter = 0;
  sandboxes = new Map<string, FakeSandbox>();
  snapshots = new Map<string, FakeSnapshotRec>();
  creates: (CreateSandboxFromImageParams | CreateSandboxFromSnapshotParams)[] =
    [];
  snapshotCreates: CreateSnapshotParams[] = [];
  volumes: { id: string; name: string; createdAt: string }[] = [];
  addSnapshot(name: string, files?: MemFs, sourceSandboxId?: string) {
    const snap = {
      cpu: 1,
      createdAt: new Date(),
      disk: 1,
      entrypoint: null,
      errorReason: null,
      general: false,
      gpu: 0,
      id: `snap-${this.snapshots.size + 1}`,
      lastUsedAt: null,
      mem: 1,
      name,
      size: null,
      sourceSandboxId: sourceSandboxId ?? null,
      state: "active",
      updatedAt: new Date(),
    } as Snapshot;
    this.snapshots.set(name, { files, snap });
    return snap;
  }
}

let world = new FakeWorld();

class FakeV0Client {
  readonly config?: Record<string, unknown>;
  constructor(config?: Record<string, unknown>) {
    this.config = config;
  }
  async create(
    params?: CreateSandboxFromImageParams | CreateSandboxFromSnapshotParams
  ): Promise<DaytonaSandbox> {
    const p = params ?? {};
    world.creates.push(p);
    if (
      p.name &&
      [...world.sandboxes.values()].some((s) => s.name === p.name)
    ) {
      throw new FakeDaytonaError(`sandbox ${p.name} already exists`, 409);
    }
    const sb = new FakeSandbox(world, p);
    if ("snapshot" in p && p.snapshot) {
      const rec = world.snapshots.get(p.snapshot);
      if (!rec) {
        throw notFound(`snapshot ${p.snapshot}`);
      }
      if (rec.files) {
        sb.store = rec.files.clone();
      }
    }
    world.sandboxes.set(sb.id, sb);
    return sb.asSdk();
  }
  async get(idOrName: string): Promise<DaytonaSandbox> {
    const sb =
      world.sandboxes.get(idOrName) ??
      [...world.sandboxes.values()].find((s) => s.name === idOrName);
    if (!sb) {
      throw notFound(`sandbox ${idOrName}`);
    }
    return sb.asSdk();
  }
  async *list(
    query?: ListSandboxesQuery
  ): AsyncIterableIterator<DaytonaSandbox> {
    let n = 0;
    for (const sb of world.sandboxes.values()) {
      if (
        query?.labels &&
        !Object.entries(query.labels).every(([k, v]) => sb.labels[k] === v)
      ) {
        continue;
      }
      if (query?.states && !query.states.includes(sb.state)) {
        continue;
      }
      if (query?.limit !== undefined && n >= query.limit) {
        return;
      }
      n++;
      yield sb.asSdk();
    }
  }
  readonly snapshot = {
    create: async (
      params: CreateSnapshotParams,
      options?: { onLogs?: (chunk: string) => void }
    ): Promise<Snapshot> => {
      world.snapshotCreates.push(params);
      const files = new MemFs();
      if (typeof params.image !== "string") {
        const img = params.image as unknown as FakeImage;
        for (const line of img.lines) {
          options?.onLogs?.(`Step: ${line}\n`);
          const copy = /^COPY\s+(\S+)\s+(\S+)/.exec(line);
          if (copy && img.contextDir) {
            files.write(
              copy[2]!,
              new Uint8Array(readFileSync(`${img.contextDir}/${copy[1]}`))
            );
          }
        }
      }
      return world.addSnapshot(params.name, files);
    },
    delete: async (s: Snapshot | string) => {
      world.snapshots.delete(typeof s === "string" ? s : s.name);
    },
    get: async (idOrName: string): Promise<Snapshot> => {
      const rec =
        world.snapshots.get(idOrName) ??
        [...world.snapshots.values()].find((r) => r.snap.id === idOrName);
      if (!rec) {
        throw notFound(`snapshot ${idOrName}`);
      }
      return rec.snap;
    },
    list: async (q?: {
      page?: number;
      limit?: number;
      sourceSandboxId?: string;
    }) => {
      const all = [...world.snapshots.values()]
        .map((r) => r.snap)
        .filter(
          (s) => !q?.sourceSandboxId || s.sourceSandboxId === q.sourceSandboxId
        );
      const limit = q?.limit ?? 10;
      const page = q?.page ?? 1;
      return {
        items: all.slice((page - 1) * limit, page * limit),
        page,
        total: all.length,
        totalPages: Math.max(1, Math.ceil(all.length / limit)),
      };
    },
  };
  readonly volume = {
    create: async (name: string) => {
      const v = {
        createdAt: new Date().toISOString(),
        id: `vol-${world.volumes.length + 1}`,
        name,
      };
      world.volumes.push(v);
      return v as never;
    },
    delete: async (v: { id: string }) => {
      world.volumes = world.volumes.filter((x) => x.id !== v.id);
    },
    get: async (name: string) => {
      const v = world.volumes.find((x) => x.name === name);
      if (!v) {
        throw notFound(`volume ${name}`);
      }
      return v as never;
    },
    list: async () => world.volumes as never,
  };
  async [Symbol.asyncDispose](): Promise<void> {}
}

class FakeImage {
  lines: string[] = [];
  contextDir?: string;
  static fromDockerfile(path: string): FakeImage {
    const img = new FakeImage();
    img.lines = readFileSync(path, "utf-8").split("\n").filter(Boolean);
    img.contextDir = path.slice(0, path.lastIndexOf("/"));
    return img;
  }
  static base(image: string): FakeImage {
    const img = new FakeImage();
    img.lines = [`FROM ${image}`];
    return img;
  }
  env(vars: Record<string, string>): FakeImage {
    this.lines.push(...Object.entries(vars).map(([k, v]) => `ENV ${k}=${v}`));
    return this;
  }
  workdir(dir: string): FakeImage {
    this.lines.push(`WORKDIR ${dir}`);
    return this;
  }
  dockerfileCommands(cmds: string[]): FakeImage {
    this.lines.push(...cmds);
    return this;
  }
}

const rootConfigs: unknown[] = [];
vi.mock("@daytona/sdk", () => ({
  Daytona: class {
    readonly v0: FakeV0Client;
    constructor(config?: Record<string, unknown>) {
      rootConfigs.push(config);
      this.v0 = new FakeV0Client(config);
    }
    async close() {}
  },
}));
vi.mock("@daytona/sdk/v0", () => ({
  Image: FakeImage,
  RootOnlyClientV0: FakeV0Client,
}));

beforeEach(() => {
  world = new FakeWorld();
});

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("daytona: pure helpers", () => {
  it("maps every Daytona state", () => {
    const cases: [DaytonaState, string][] = [
      ["started", "running"],
      ["snapshotting", "running"],
      ["creating", "creating"],
      ["pulling_snapshot", "creating"],
      ["stopping", "suspending"],
      ["stopped", "stopped"],
      ["paused", "paused"],
      ["archived", "archived"],
      ["destroyed", "destroyed"],
      ["build_failed", "error"],
      ["unknown", "unknown"],
    ];
    for (const [s, want] of cases) {
      expect(mapDaytonaState(s)).toBe(want);
    }
    expect(mapDaytonaState(undefined)).toBe("unknown");
  });

  it("maps errors by status code", () => {
    const e = (status: number) => new FakeDaytonaError("x", status);
    expect(mapDaytonaError(e(401))?.code).toBe("Unauthorized");
    expect(mapDaytonaError(e(403))?.code).toBe("Unauthorized");
    expect(mapDaytonaError(e(404))?.code).toBe("NotFound");
    expect(mapDaytonaError(e(409))?.code).toBe("Conflict");
    const q = mapDaytonaError(e(429));
    expect(q?.code).toBe("QuotaExceeded");
    expect(q?.retryable).toBe(true);
    expect(mapDaytonaError(e(408))?.code).toBe("Timeout");
    expect(mapDaytonaError(new Error("operation timed out"))?.code).toBe(
      "Timeout"
    );
    expect(mapDaytonaError(new Error("boom"))).toBeUndefined();
  });

  it("maps egress policies", () => {
    expect(egressToDaytona({ mode: "block-all" })).toEqual({
      networkBlockAll: true,
    });
    expect(egressToDaytona({ mode: "allow-all" })).toEqual({
      networkBlockAll: false,
    });
    expect(
      egressToDaytona({
        cidrs: ["10.0.0.0/8"],
        domains: ["a.com", "*.b.io"],
        mode: "allow-list",
      })
    ).toEqual({
      domainAllowList: "a.com,*.b.io",
      networkAllowList: "10.0.0.0/8",
    });
    expect(() =>
      egressToDaytona({ deny: { domains: ["x"] }, mode: "allow-all" })
    ).toThrow(/deny/);
  });

  it("derives stable names and parses ssh commands", () => {
    expect(nameFromIdempotencyKey("abc")).toBe(nameFromIdempotencyKey("abc"));
    expect(nameFromIdempotencyKey("x".repeat(100)).length).toBeLessThanOrEqual(
      63
    );
    expect(parseSshCommand("ssh -p 2222 tok@ssh.example.io", "tok")).toEqual({
      host: "ssh.example.io",
      port: 2222,
      user: "tok",
    });
  });
});

describe("daytona: spec mapping", () => {
  it("maps a rich create spec onto v0 create params", async () => {
    const client = createSandboxClient({
      provider: daytona({ apiKey: "k", autoArchiveInterval: 30, target: "eu" }),
      telemetry: false,
    });
    world.volumes.push({ createdAt: "", id: "vol-x", name: "data" });
    await client.create({
      env: { A: "1" },
      idempotencyKey: "idem-1",
      lifecycle: {
        idleTimeoutMs: 10 * 60_000,
        maxAgeMs: 2 * 3_600_000,
        onIdle: "pause",
      },
      metadata: { team: "x" },
      network: { domains: ["pypi.org"], mode: "allow-list" },
      region: "us",
      resources: { diskMB: 10_240, gpu: "H100", memoryMB: 4096, vcpus: 2 },
      secrets: [
        { envVar: "API_KEY", name: "prod-api-key" },
        { name: "INLINE", value: "v" },
      ],
      template: "debian:12",
      volumes: [{ id: "data", mountPath: "/data" }],
    });
    expect(world.creates[0]).toMatchObject({
      autoArchiveInterval: 30,
      autoPauseInterval: 10,
      autoStopInterval: 0,
      domainAllowList: "pypi.org",
      envVars: { A: "1", INLINE: "v" },
      image: "debian:12",
      labels: { team: "x" },
      name: nameFromIdempotencyKey("idem-1"),
      resources: { cpu: 2, disk: 10, gpu: 1, gpuType: "H100", memory: 4 },
      secrets: { API_KEY: "prod-api-key" },
      target: "us",
      ttlMinutes: 120,
      volumes: [{ mountPath: "/data", volumeId: "vol-x" }],
    });
    expect(rootConfigs.at(-1)).toEqual({
      apiKey: "k",
      jwtToken: undefined,
      organizationId: undefined,
    });
  });

  it("uses snapshots for non-image templates and fromSnapshot; destroy-on-idle deletes", async () => {
    world.addSnapshot("my-snap");
    const client = createSandboxClient({
      provider: daytona({ apiKey: "k" }),
      telemetry: false,
    });
    await client.create({
      lifecycle: { idleTimeoutMs: 60_000, onIdle: "destroy" },
      template: "my-snap",
    });
    await client.create({ fromSnapshot: "my-snap" });
    expect(world.creates[0]).toMatchObject({
      autoDeleteInterval: 0,
      autoStopInterval: 1,
      snapshot: "my-snap",
    });
    expect(world.creates[1]).toMatchObject({ snapshot: "my-snap" });
  });

  it("a retried create with the same idempotency key returns the same sandbox", async () => {
    const p = daytona({ apiKey: "k" });
    const ctx = { attempt: 1, fetch, idempotencyKey: "same" };
    const a = await p.create({}, ctx);
    const b = await p.create({}, ctx);
    expect(b.id).toBe(a.id);
  });

  it("list honors metadata, state and limit", async () => {
    const p = daytona({ apiKey: "k" });
    const ctx = { attempt: 1, fetch };
    for (let i = 0; i < 5; i++) {
      await p.create({ metadata: { g: i % 2 ? "odd" : "even" } }, ctx);
    }
    const ids = async (f: Parameters<NonNullable<typeof p.list>>[0]) => {
      const out: string[] = [];
      for await (const s of p.list!(f, ctx)) {
        out.push(s.id);
      }
      return out;
    };
    expect(await ids({ metadata: { g: "even" } })).toHaveLength(3);
    expect(await ids({ limit: 2 })).toHaveLength(2);
    expect(await ids({ state: "paused" })).toHaveLength(0);
    const first = [...world.sandboxes.values()][0]!;
    first.state = "paused";
    expect(await ids({ state: "paused" })).toEqual([first.id]);
  });

  it("setTimeout maps to a wall-clock TTL in minutes", async () => {
    const client = createSandboxClient({
      provider: daytona({ apiKey: "k" }),
      telemetry: false,
    });
    const sb = await client.create();
    await sb.setTimeout(90_000);
    expect([...world.sandboxes.values()][0]!.ttl).toBe(2);
  });

  it("previews: header token for public links, signed URL for private", async () => {
    const client = createSandboxClient({
      provider: daytona({ apiKey: "k" }),
      telemetry: false,
    });
    const sb = await client.create();
    const pub = await sb.ports.expose(3000);
    expect(pub.auth).toEqual({
      headers: { "X-Daytona-Preview-Token": "ptok" },
      type: "header",
    });
    const priv = await sb.ports.expose(3000, { visibility: "private" });
    expect(priv.auth).toEqual({ type: "signed-url" });
    expect(priv.wsUrl).toBe("wss://3000-stok.proxy.daytona.works/");
  });

  it("volumes and template lookup paginate snapshots", async () => {
    const p = daytona({ apiKey: "k" });
    const ctx = { attempt: 1, fetch };
    const v = await p.volumes!.create({ name: "v1" }, ctx);
    expect((await p.volumes!.get("v1", ctx))?.id).toBe(v.id);
    await p.volumes!.delete(v.id, ctx);
    expect(await p.volumes!.get("v1", ctx)).toBeUndefined();
    for (let i = 0; i < 25; i++) {
      world.addSnapshot(`filler-${i}`);
    }
    const key = "ab".repeat(32);
    world.addSnapshot(`custom-${key.slice(0, 16)}`);
    const ref = await p.templates!.lookup(key, ctx);
    expect(ref?.id).toBe(`custom-${key.slice(0, 16)}`);
    expect(await p.templates!.lookup("cd".repeat(32), ctx)).toBeUndefined();
  });
});

describe("daytona: kill escalation (TERM, grace, KILL)", () => {
  const setup = async () => {
    const client = createSandboxClient({
      provider: daytona({ apiKey: "k" }),
      telemetry: false,
    });
    const sb = await client.create();
    const fake = [...world.sandboxes.values()][0]!.process;
    return { fake, sb };
  };
  const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  it("commands.kill(id) escalates to SIGKILL for a process that ignores TERM", async () => {
    const { sb, fake } = await setup();
    fake.ignoreTerm = true;
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await sb.commands.kill(p.id);
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM", "KILL"]);
    expect(fake.signals.every((s) => s.sessionId === p.id)).toBe(true);
    expect(fake.deleted).toEqual([p.id]);
    expect(fake.deletedStillRunning).toEqual([]);
    const r = await p.wait();
    expect(r.exitCode).not.toBe(0);
  }, 15_000);

  it("a process that exits on TERM is not sent KILL, and kill returns quickly", async () => {
    const { sb, fake } = await setup();
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    const t0 = Date.now();
    await sb.commands.kill(p.id);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM"]);
    expect(fake.deleted).toEqual([p.id]);
    expect(fake.deletedStillRunning).toEqual([]);
  });

  it("process.kill() escalates the same way and reports a kill", async () => {
    const { sb, fake } = await setup();
    fake.ignoreTerm = true;
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await p.kill();
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM", "KILL"]);
    expect(fake.deletedStillRunning).toEqual([]);
    const r = await p.wait();
    expect(r.exitCode).toBe(137);
  }, 15_000);

  it("a kill right after spawn lands before the command is started (commands.kill)", async () => {
    const { sb, fake } = await setup();
    fake.createDelayMs = 150;
    const p = await sb.commands.spawn("sleep 600");
    // The session does not exist yet; this used to be a no-op delete.
    await sb.commands.kill(p.id);
    await settle(300);
    expect(fake.executed).toEqual([]);
    expect(fake.deletedStillRunning).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(false);
  });

  it("a kill right after spawn lands before the command is started (process.kill)", async () => {
    const { sb, fake } = await setup();
    fake.createDelayMs = 150;
    const p = await sb.commands.spawn("sleep 600");
    await p.kill();
    await settle(300);
    expect(fake.executed).toEqual([]);
    expect(fake.deletedStillRunning).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(false);
  });

  it("a kill while executeSessionCommand is in flight waits for it, then signals it", async () => {
    const { sb, fake } = await setup();
    fake.ignoreTerm = true;
    const exec = fake.executeSessionCommand.bind(fake);
    fake.executeSessionCommand = async (
      id: string,
      req: Parameters<Process["executeSessionCommand"]>[1]
    ) => {
      await settle(150);
      return exec(id, req);
    };
    const p = await sb.commands.spawn("sleep 600");
    await settle(30); // createSession is done; the exec is still pending
    await sb.commands.kill(p.id);
    expect(fake.executed).toEqual(["sleep 600"]);
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM", "KILL"]);
    expect(fake.deletedStillRunning).toEqual([]);
  }, 15_000);

  it("a timeout kills the command with a signal, not just a session delete", async () => {
    const { sb, fake } = await setup();
    await expect(
      sb.commands.run("sleep 600", { timeoutMs: 150 })
    ).rejects.toMatchObject({ code: "Timeout" });
    await settle(400);
    expect(fake.signals.map((s) => s.signal)).toContain("TERM");
    expect(fake.deletedStillRunning).toEqual([]);
  });

  it("commands.kill(id) rejects when the signal exec fails, and keeps the session to retry", async () => {
    const { sb, fake } = await setup();
    fake.killExecFails = true;
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await expect(sb.commands.kill(p.id)).rejects.toMatchObject({
      code: "Provider",
    });
    expect(fake.deleted).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(true);
    // The same id still works once the exec does.
    fake.killExecFails = false;
    await sb.commands.kill(p.id);
    expect(fake.deleted).toEqual([p.id]);
    expect(fake.deletedStillRunning).toEqual([]);
  }, 15_000);

  it("the handle's own kill() is best effort: it deletes the session when the exec fails", async () => {
    const { sb, fake } = await setup();
    fake.killExecFails = true;
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await expect(p.kill()).resolves.toBeUndefined();
    expect(fake.deleted).toEqual([p.id]);
    expect(fake.signals).toEqual([]);
    for (const c of fake.sessions.get(p.id) ?? []) {
      c.ac.abort();
    }
  }, 15_000);

  it("commands.kill resolves when the signal ended the command and its handle already dropped the session", async () => {
    const { sb, fake } = await setup();
    fake.dropOnSignal = true;
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await expect(sb.commands.kill(p.id)).resolves.toBeUndefined();
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM"]);
  });

  it("commands.kill(unknown id) rejects with NotFound", async () => {
    const { sb } = await setup();
    await expect(sb.commands.kill("sbox-does-not-exist")).rejects.toMatchObject(
      { code: "NotFound" }
    );
  });

  it("a deleteSession failure propagates from commands.kill", async () => {
    const { sb, fake } = await setup();
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    fake.deleteError = new FakeDaytonaError("boom", 500);
    await expect(sb.commands.kill(p.id)).rejects.toMatchObject({
      code: "Provider",
    });
    fake.deleteError = undefined;
    await sb.commands.kill(p.id);
  }, 15_000);

  it("honours the signal: KILL skips the grace, others escalate", async () => {
    const { sb, fake } = await setup();
    fake.ignoreTerm = true;
    const a = await sb.commands.spawn("sleep 600");
    await settle();
    await sb.commands.kill(a.id, "SIGKILL");
    expect(fake.signals.map((s) => s.signal)).toEqual(["KILL"]);
    const b = await sb.commands.spawn("sleep 601");
    await settle();
    fake.signals.length = 0;
    await sb.commands.kill(b.id, "SIGINT");
    expect(fake.signals.map((s) => s.signal)).toEqual(["INT", "KILL"]);
    expect(fake.scripts.at(-1)).toContain("sig='INT'");
    await expect(
      sb.commands.kill(b.id, "TERM; rm -rf /")
    ).rejects.toMatchObject({ code: "Validation" });
  }, 15_000);

  it("a hung createSession does not hang kill(); the command is stopped once it starts", async () => {
    const { sb, fake } = await setup();
    fake.createDelayMs = 2600;
    const p = await sb.commands.spawn("sleep 600");
    const t0 = Date.now();
    await sb.commands.kill(p.id);
    expect(Date.now() - t0).toBeLessThan(3500);
    await settle(1200);
    expect(fake.executed).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(false);
    expect(fake.deletedStillRunning).toEqual([]);
  }, 15_000);

  it("a slow start (executeSessionCommand > 2 s): handle kill() still stops the command once it starts", async () => {
    const { sb, fake } = await setup();
    fake.executeDelayMs = 2600;
    const p = await sb.commands.spawn("sleep 600");
    await settle(100); // createSession is done; the exec is pending
    const t0 = Date.now();
    await p.kill();
    // kill() gives up waiting after 2 s instead of hanging with the start.
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(fake.signals).toEqual([]);
    await vi.waitFor(() => expect(fake.deleted).toEqual([p.id]), {
      timeout: 5000,
    });
    expect(fake.executed).toEqual(["sleep 600"]);
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM"]);
    expect(fake.signals.every((s) => s.sessionId === p.id)).toBe(true);
    expect(fake.sessions.has(p.id)).toBe(false);
    expect(fake.deletedStillRunning).toEqual([]);
    expect((await p.wait()).exitCode).toBe(137);
  }, 15_000);

  it("a slow start (executeSessionCommand > 2 s): timeoutMs still stops the command once it starts", async () => {
    const { sb, fake } = await setup();
    fake.executeDelayMs = 2600;
    await expect(
      sb.commands.run("sleep 600", { timeoutMs: 200 })
    ).rejects.toMatchObject({ code: "Timeout" });
    await vi.waitFor(() => expect(fake.deleted).toHaveLength(1), {
      timeout: 6000,
    });
    expect(fake.executed).toEqual(["sleep 600"]);
    expect(fake.signals.map((s) => s.signal)).toEqual(["TERM"]);
    expect(fake.sessions.size).toBe(0);
    expect(fake.deletedStillRunning).toEqual([]);
  }, 15_000);

  it("a slow start: commands.kill(id, signal) uses its signal for the late stop", async () => {
    const { sb, fake } = await setup();
    fake.executeDelayMs = 2600;
    const p = await sb.commands.spawn("sleep 600");
    await settle(100);
    await sb.commands.kill(p.id, "INT");
    await vi.waitFor(() => expect(fake.deleted).toEqual([p.id]), {
      timeout: 5000,
    });
    expect(fake.signals.map((s) => s.signal)).toEqual(["INT"]);
  }, 15_000);

  it("two commands.kill(id) calls during a start both succeed", async () => {
    const { sb, fake } = await setup();
    fake.createDelayMs = 150;
    const p = await sb.commands.spawn("sleep 600");
    const results = await Promise.allSettled([
      sb.commands.kill(p.id),
      sb.commands.kill(p.id),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    await settle(300);
    expect(fake.executed).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(false);
  });

  it("accepts a numeric signal; rejects 0 and unknown signals with Validation, without any exec", async () => {
    const { sb, fake } = await setup();
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    for (const bad of ["0", 0, "FOO", "SIGFOO", "99"]) {
      await expect(sb.commands.kill(p.id, bad as string)).rejects.toMatchObject(
        { code: "Validation" }
      );
    }
    expect(fake.scripts).toEqual([]);
    expect(fake.sessions.has(p.id)).toBe(true);
    await sb.commands.kill(p.id, 9 as unknown as string);
    expect(fake.signals.map((s) => s.signal)).toEqual(["KILL"]);
  }, 15_000);

  it("runs the whole escalation in one exec, under sh: signal, a 2 s grace, then KILL", async () => {
    const { sb, fake } = await setup();
    const p = await sb.commands.spawn("sleep 600");
    await settle();
    await sb.commands.kill(p.id);
    expect(fake.scripts).toHaveLength(1);
    // zsh, the exec's default shell on Daytona, would not word-split the script.
    expect(fake.rawCommands[0]).toMatch(/^sh -c '/);
    const script = fake.scripts[0]!;
    expect(script).toContain(`sid='${p.id}'`);
    expect(script).toContain("sig='TERM'");
    // Processes are the ones whose stdout/stderr is the session's output log.
    expect(script).toContain("/.daytona/sessions/");
    expect(script).toContain("ls -l /proc/[0-9]*/fd/1 /proc/[0-9]*/fd/2");
    // pids and process groups 0 and 1 (the daemon) are skipped.
    expect(script).toContain('[ "$x" -gt 1 ]');
    expect(script).toContain('[ "$pg" -gt 1 ]');
    // Signal, poll group liveness for 20 x 0.1 s = 2 s, then KILL.
    const term = script.indexOf('send "$sig"');
    const grace = script.indexOf('[ "$n" -lt 20 ]');
    const kill = script.lastIndexOf("send KILL");
    expect(term).toBeGreaterThan(-1);
    expect(grace).toBeGreaterThan(term);
    expect(kill).toBeGreaterThan(grace);
    expect(script).toContain("sleep 0.1");
    expect(script).toContain('kill -s 0 -- "-$pg"');
    expect(script).toContain('kill -s "$1" -- "-$pg"');
    // On a `sleep` without fractions the grace must not stretch past 2 s.
    expect(script).toContain("n=$((n + 10))");
  });

  it("refuses an unsafe session id with Validation, without any exec", async () => {
    const { sb, fake } = await setup();
    await expect(sb.commands.kill("x'; rm -rf / #")).rejects.toMatchObject({
      code: "Validation",
    });
    expect(fake.scripts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The real kill script, in real shells. The fakes above never run it, so a
// script that does nothing would pass them (that is how it shipped once: the
// exec's default shell on Daytona is zsh, which does not word-split unquoted
// expansions). These run the exact command the adapter sends, under the shells
// the exec may use, against a process that ignores TERM.
// ---------------------------------------------------------------------------

const hasZsh = (() => {
  try {
    return spawnSync("zsh", ["-c", "exit 0"]).status === 0;
  } catch {
    return false;
  }
})();

const hasPerl = spawnSync("perl", ["-e", "exit 0"]).status === 0;

/** Alive and not a zombie (a killed orphan stays a zombie if nothing reaps it). */
const procAlive = (pid: number): boolean => {
  try {
    const st = readFileSync(`/proc/${pid}/stat`, "utf-8");
    return st.slice(st.lastIndexOf(")") + 2, st.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
};

const waitFor = async (what: string, fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe.skipIf(process.platform !== "linux")(
  "daytona: kill script in real shells (Linux)",
  () => {
    let dir: string;
    const started: ChildProcess[] = [];
    const pids: number[] = [];

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "sbox-kill-"));
    });
    afterEach(() => {
      // Pids written by the fixtures, including ones whose test threw before
      // `readPid` registered them (a `setsid` child is outside the launcher's group).
      try {
        for (const f of readdirSync(dir)) {
          if (f.endsWith(".pid")) {
            const n = Number(readFileSync(join(dir, f), "utf-8").trim());
            if (n > 0) {
              pids.push(n);
            }
          }
        }
      } catch {
        /* nothing written */
      }
      for (const pid of pids.splice(0)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* gone */
        }
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
      started.length = 0;
      rmSync(dir, { force: true, recursive: true });
    });

    /**
     * Start `script` the way the daemon starts a session command: its own
     * session and group, stdout and stderr on `<dir>/.daytona/sessions/<sid>/c1/stdout.pipe`.
     */
    const startInSession = (sid: string, script: string): ChildProcess => {
      const cdir = join(dir, ".daytona", "sessions", sid, "c1");
      mkdirSync(cdir, { recursive: true });
      const fd = openSync(join(cdir, "stdout.pipe"), "a");
      const child = spawn("sh", ["-c", script], {
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      closeSync(fd);
      started.push(child);
      pids.push(child.pid!);
      return child;
    };
    const pidFile = (name: string) => join(dir, name);
    const inDir = (...parts: string[]) => join(dir, ...parts);
    const readPid = (name: string): number => {
      const n = Number(readFileSync(pidFile(name), "utf-8").trim());
      pids.push(n);
      return n;
    };
    const hasPidFile = (name: string) => {
      try {
        return Number(readFileSync(pidFile(name), "utf-8").trim()) > 0;
      } catch {
        return false;
      }
    };

    const run = (shell: string, command: string) =>
      new Promise<{ code: number | null; ms: number; out: string }>(
        (resolve, reject) => {
          const t0 = Date.now();
          const p = spawn(shell, ["-c", command], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          p.stdout.on("data", (d) => (out += String(d)));
          p.stderr.on("data", (d) => (out += String(d)));
          p.on("error", reject);
          p.on("close", (code) => resolve({ code, ms: Date.now() - t0, out }));
        }
      );

    for (const shell of ["sh", "zsh"]) {
      it(`${shell}: TERM-ignoring command, a setsid child with redirected output, other session untouched`, async (ctx) => {
        if (shell === "zsh" && !hasZsh) {
          ctx.skip("zsh is not installed");
          return;
        }
        const sid = `sbox-${shell}-1`;
        // The command: ignores TERM, and starts a setsid child that ignores TERM
        // and has its own output redirected away from the session log.
        startInSession(
          sid,
          [
            'trap "" TERM',
            `setsid sh -c 'trap "" TERM; echo $$ > "${pidFile("child.pid")}"; exec sleep 603' >/dev/null 2>&1 &`,
            `echo $$ > "${pidFile("leader.pid")}"`,
            "exec sleep 600",
          ].join("\n")
        );
        // A second session on the same machine.
        startInSession(
          `${sid}-other`,
          `trap "" TERM; echo $$ > "${pidFile("other.pid")}"; exec sleep 604`
        );
        await waitFor("processes", () =>
          ["leader.pid", "child.pid", "other.pid"].every(hasPidFile)
        );
        const leader = readPid("leader.pid");
        const child = readPid("child.pid");
        const other = readPid("other.pid");
        expect([leader, child, other].every(procAlive)).toBe(true);

        // The adapter's exact command, under the shell the exec may use.
        const r = await run(shell, sessionKillCommand(sid));

        expect(r.code).toBe(0);
        expect(r.out).toContain("sbox-kill: TERM pgs=");
        expect(r.out).toContain("sbox-kill: KILL pgs=");
        expect(r.ms).toBeLessThan(6000);
        await waitFor(
          "kill",
          () => !procAlive(leader) && !procAlive(child),
          2000
        );
        expect(procAlive(other)).toBe(true);
      }, 20_000);

      it(`${shell}: a command that exits on TERM is not sent KILL`, async (ctx) => {
        if (shell === "zsh" && !hasZsh) {
          ctx.skip("zsh is not installed");
          return;
        }
        const sid = `sbox-${shell}-2`;
        startInSession(
          sid,
          `echo $$ > "${pidFile("leader.pid")}"; exec sleep 600`
        );
        await waitFor("leader", () => hasPidFile("leader.pid"));
        const leader = readPid("leader.pid");
        const r = await run(shell, sessionKillCommand(sid));
        expect(r.code).toBe(0);
        expect(r.out).toContain("sbox-kill: gone after TERM");
        expect(r.out).not.toContain("sbox-kill: KILL");
        expect(r.ms).toBeLessThan(2000);
        await waitFor("kill", () => !procAlive(leader), 2000);
      }, 20_000);

      it(`${shell}: a process name with a newline cannot point the kill at another session`, async (ctx) => {
        if (shell === "zsh" && !hasZsh) {
          ctx.skip("zsh is not installed");
          return;
        }
        const sid = `sbox-${shell}-4`;
        // A bystander session, whose group the spoofer will try to name.
        startInSession(
          `${sid}-other`,
          `trap "" TERM; echo $$ > "${pidFile("other.pid")}"; exec sleep 605`
        );
        await waitFor("other", () => hasPidFile("other.pid"));
        const other = readPid("other.pid");
        // comm is capped at 15 bytes: "a) S 1 <pgid>\n" fits for a pgid of up to 7 digits.
        const sleepBin = spawnSync("sh", ["-c", "command -v sleep"], {
          encoding: "utf-8",
        }).stdout.trim();
        if (realpathSync(sleepBin).endsWith("busybox")) {
          // A copy of the busybox binary under another name is not an applet.
          ctx.skip("sleep is a busybox applet");
          return;
        }
        const spoof = inDir(`a) S 1 ${other}\n`);
        copyFileSync(sleepBin, spoof);
        // /proc/<pid>/stat of this process reads "<pid> (a) S 1 <other>\n) S 1 <own>...":
        // its first line says "state S, parent 1, group <other>".
        startInSession(
          sid,
          `trap "" TERM; echo $$ > "${pidFile("leader.pid")}"; exec '${spoof}' 600`
        );
        await waitFor("leader", () => hasPidFile("leader.pid"));
        const leader = readPid("leader.pid");
        expect(
          readFileSync(`/proc/${leader}/stat`, "utf-8").split("\n").length
        ).toBeGreaterThan(2);

        const r = await run(shell, sessionKillCommand(sid));

        expect(r.code).toBe(0);
        expect(r.out).toContain("sbox-kill: KILL pgs=");
        await waitFor("kill", () => !procAlive(leader), 2000);
        expect(procAlive(other)).toBe(true);
      }, 20_000);

      it(`${shell}: only the daemon's <sid>/<cmd>/<file> counts as the session's log`, async (ctx) => {
        if (shell === "zsh" && !hasZsh) {
          ctx.skip("zsh is not installed");
          return;
        }
        const sid = `sbox-${shell}-5`;
        startInSession(
          sid,
          `echo $$ > "${pidFile("leader.pid")}"; exec sleep 600`
        );
        // Unrelated processes writing under a look-alike path.
        const decoys: [string, string][] = [
          ["flat.pid", inDir("x", ".daytona", "sessions", sid, "mine.log")],
          [
            "deep.pid",
            inDir("x", ".daytona", "sessions", sid, "a", "b", "stdout.pipe"),
          ],
        ];
        for (const [name, log] of decoys) {
          mkdirSync(join(log, ".."), { recursive: true });
          const fd = openSync(log, "a");
          const child = spawn(
            "sh",
            ["-c", `echo $$ > "${pidFile(name)}"; exec sleep 606`],
            { detached: true, stdio: ["ignore", fd, fd] }
          );
          closeSync(fd);
          started.push(child);
          pids.push(child.pid!);
        }
        await waitFor("processes", () =>
          ["leader.pid", "flat.pid", "deep.pid"].every(hasPidFile)
        );
        const leader = readPid("leader.pid");
        const flat = readPid("flat.pid");
        const deep = readPid("deep.pid");

        const r = await run(shell, sessionKillCommand(sid));

        expect(r.code).toBe(0);
        await waitFor("kill", () => !procAlive(leader), 2000);
        expect(procAlive(flat)).toBe(true);
        expect(procAlive(deep)).toBe(true);
      }, 20_000);

      it(`${shell}: a process that moves to a new group on TERM is still reached by the final KILL`, async (ctx) => {
        if ((shell === "zsh" && !hasZsh) || !hasPerl) {
          ctx.skip("zsh or perl is not installed");
          return;
        }
        const sid = `sbox-${shell}-6`;
        // The worker is not a session leader, so it may call setpgrp. On TERM it
        // replaces itself with a perl that moves to a new group and ignores TERM.
        writeFileSync(
          inDir("move.pl"),
          'setpgrp(0, 0); $SIG{TERM} = "IGNORE"; sleep 600;\n'
        );
        writeFileSync(
          inDir("worker.sh"),
          [
            `echo $$ > "${pidFile("worker.pid")}"`,
            `trap 'exec perl "${inDir("move.pl")}"' TERM`,
            "while :; do sleep 0.1; done",
            "",
          ].join("\n")
        );
        startInSession(
          sid,
          [
            `sh "${inDir("worker.sh")}" &`,
            `echo $$ > "${pidFile("leader.pid")}"`,
            "wait",
          ].join("\n")
        );
        await waitFor("processes", () =>
          ["leader.pid", "worker.pid"].every(hasPidFile)
        );
        const leader = readPid("leader.pid");
        const worker = readPid("worker.pid");

        const r = await run(shell, sessionKillCommand(sid));

        expect(r.code).toBe(0);
        expect(r.out).toContain("sbox-kill: KILL pgs=");
        await waitFor("kill", () => !procAlive(worker), 2000);
        expect(procAlive(leader)).toBe(false);
      }, 20_000);

      it(`${shell}: a KILL request skips the grace; nothing to do is a clean no-op`, async (ctx) => {
        if (shell === "zsh" && !hasZsh) {
          ctx.skip("zsh is not installed");
          return;
        }
        const sid = `sbox-${shell}-3`;
        startInSession(
          sid,
          `trap "" TERM; echo $$ > "${pidFile("leader.pid")}"; exec sleep 600`
        );
        await waitFor("leader", () => hasPidFile("leader.pid"));
        const leader = readPid("leader.pid");
        const r = await run(shell, sessionKillCommand(sid, "KILL"));
        expect(r.code).toBe(0);
        expect(r.out).toContain("sbox-kill: KILL pgs=");
        expect(r.ms).toBeLessThan(1500);
        await waitFor("kill", () => !procAlive(leader), 2000);
        const again = await run(shell, sessionKillCommand(sid));
        expect(again.code).toBe(0);
        expect(again.out).toContain("sbox-kill: no process holds session");
      }, 20_000);
    }
  }
);

describe("daytona: conformance (offline, fake SDK)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("declares its capabilities", () => {
    const p = daytona({ apiKey: "k" });
    expect(p.capabilities).toBe(DAYTONA_CAPS);
    expect(p.flags.previewBrowserAuth).toBe(true);
    expect(p.flags.templateSources).toEqual(["dockerfile", "image"]);
  });

  it("passes the shared suite through the adapter", async () => {
    const report = await runConformance(daytona({ apiKey: "k" }), {
      live: true,
      template: {
        source: {
          context: { "hello.txt": "hi" },
          dockerfile: "FROM debian:12\nCOPY hello.txt /app/hello.txt\n",
        },
      },
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(35);
  }, 60_000);
});
