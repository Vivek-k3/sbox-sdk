import type * as SDK from "@insforge/instabox-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CallContext,
  DriverHandle,
  DriverExec,
  OutputEvent,
} from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient, browserUrl } from "../index.js";
import { memory } from "../memory/index.js";
import {
  instabox,
  mapInstaboxError,
  mapInstaboxState,
  toInstaboxOptions,
} from "./index.js";

const real = await vi.importActual<typeof import("@insforge/instabox-sdk")>(
  "@insforge/instabox-sdk"
);
const backend = memory(); // MiniShell and filesystem, not canned command results.
const ctx = (extra: Partial<CallContext> = {}): CallContext => ({
  attempt: 1,
  fetch: globalThis.fetch,
  ...extra,
});
const calls: { method: string; args: unknown }[] = [];
const machines = new Map<string, FakeSandbox>();
const snapshots = new Map<string, { snapshot: SDK.Snapshot; memId: string }>();
let seq = 0;
let failCreate = 0;
const record = (method: string, args?: unknown) => calls.push({ method, args });
const callsOf = (method: string) =>
  calls.filter((c) => c.method === method).map((c) => c.args);

async function sdk<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SandboxError)
      throw new real.InstaboxError(e.message, {
        status: e.code === "NotFound" ? 404 : 400,
      });
    throw e;
  }
}
async function collect(
  ex: DriverExec,
  opts: SDK.CommandOptions,
  merged = false
): Promise<SDK.CommandResult> {
  let exitCode = -1;
  let stderr = "";
  let stdout = "";
  const abort = () => {
    void ex.kill();
  };
  opts.signal?.addEventListener("abort", abort, { once: true });
  if (opts.signal?.aborted) abort();
  try {
    for await (const ev of ex) {
      if (ev.type === "stdout" || (merged && ev.type === "stderr")) {
        stdout += ev.data;
        await opts.onStdout?.(ev.data);
      } else if (ev.type === "stderr") {
        stderr += ev.data;
        await opts.onStderr?.(ev.data);
      } else if (ev.type === "exit") exitCode = ev.exitCode;
    }
    if (opts.signal?.aborted)
      throw new real.InstaboxError("aborted", { code: "aborted" });
    const result: SDK.CommandResult = {
      stdout,
      stderr,
      exitCode,
      timedOut: false,
      truncated: false,
    };
    if (exitCode !== 0) throw new real.CommandExitError(result);
    return result;
  } finally {
    opts.signal?.removeEventListener("abort", abort);
  }
}
class FakeCommands implements Pick<SDK.Commands, "run"> {
  readonly sb: FakeSandbox;
  constructor(sb: FakeSandbox) {
    this.sb = sb;
  }
  run(
    cmd: string,
    opts: SDK.CommandOptions & { background: true }
  ): Promise<SDK.CommandHandle>;
  run(
    cmd: string,
    opts?: SDK.CommandOptions & { background?: false }
  ): Promise<SDK.CommandResult>;
  run(
    cmd: string,
    opts?: SDK.CommandOptions
  ): Promise<SDK.CommandResult | SDK.CommandHandle>;
  async run(
    cmd: string,
    opts: SDK.CommandOptions = {}
  ): Promise<SDK.CommandResult | SDK.CommandHandle> {
    record("commands.run", { cmd, opts });
    if (
      opts.background &&
      (opts.stdin !== undefined || opts.onStdout || opts.onStderr)
    )
      throw new real.InstaboxError("bad background options", {
        code: "bad_request",
      });
    const ex = this.sb.mem.exec(
      cmd,
      {
        cwd: opts.cwd,
        env: { ...this.sb.opts.envs, ...opts.envs },
        stdin: opts.stdin,
        timeoutMs: opts.timeoutMs,
      },
      ctx()
    );
    if (opts.background) {
      const jobId = `job-${++seq}`;
      return {
        jobId,
        pid: seq,
        kill: async () => {
          record("job.kill", jobId);
          await ex.kill();
          return true;
        },
        wait: (waitOpts = {}) => {
          record("job.wait", waitOpts);
          return collect(ex, { ...waitOpts }, true);
        },
      } satisfies SDK.CommandHandle;
    }
    return collect(ex, opts);
  }
}
class FakeFiles implements Pick<
  SDK.Files,
  "read" | "write" | "list" | "readStream"
> {
  readonly sb: FakeSandbox;
  constructor(sb: FakeSandbox) {
    this.sb = sb;
  }
  read(
    path: string,
    opts?: { format?: "text"; maxBytes?: number }
  ): Promise<string>;
  read(
    path: string,
    opts: { format: "bytes"; maxBytes?: number }
  ): Promise<Uint8Array>;
  async read(
    path: string,
    opts?: { format?: "text" | "bytes"; maxBytes?: number }
  ): Promise<string | Uint8Array> {
    record("files.read", opts);
    const data = await sdk(() => this.sb.mem.readFile(path, ctx()));
    if (data.length > (opts?.maxBytes ?? 10 * 1024 ** 2))
      throw new real.InstaboxError("file too large", {
        code: "file_too_large",
      });
    return opts?.format === "bytes"
      ? data
      : new TextDecoder("utf-8", { fatal: true }).decode(data);
  }
  async write(
    path: string,
    data: SDK.WriteData,
    opts?: SDK.WriteOptions
  ): Promise<SDK.WriteInfo> {
    opts?.signal?.throwIfAborted();
    let bytes: Uint8Array;
    if (typeof data === "string") bytes = new TextEncoder().encode(data);
    else if (data instanceof Uint8Array) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else {
      const chunks: Uint8Array[] = [];
      if (data instanceof ReadableStream) {
        const reader = data.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
      } else
        for await (const chunk of data)
          chunks.push(
            typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk
          );
      bytes = new Uint8Array(Buffer.concat(chunks));
    }
    await this.sb.mem.writeFile(path, bytes, ctx());
    return { path };
  }
  list: SDK.Files["list"] = async (path) =>
    (await this.sb.mem.listDir!(path, ctx())).map((e) => ({
      ...e,
      type: e.type === "dir" ? "dir" : "file",
    }));
  readStream: SDK.Files["readStream"] = async (path) => {
    const bytes = await sdk(() => this.sb.mem.readFile(path, ctx()));
    // Node's ReadableStream provides both documented interfaces.
    return new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
  };
}
class FakeSandbox implements Pick<
  SDK.Sandbox,
  | "sandboxId"
  | "getInfo"
  | "pause"
  | "resume"
  | "stop"
  | "kill"
  | "getMetrics"
  | "createSnapshot"
  | "sshCredentials"
> {
  readonly sandboxId = `m-${++seq}`;
  readonly commands = new FakeCommands(this);
  readonly files = new FakeFiles(this);
  readonly published = new Map<number, SDK.PublicPort>();
  state: SDK.MachineState = "running";
  readonly ports = {
    publish: async (
      port: number,
      opts?: SDK.PublishPortOpts
    ): Promise<SDK.PublicPort> => {
      record("ports.publish", { port, opts });
      const old = this.published.get(port);
      const access = opts?.access ?? old?.access ?? "public";
      const token =
        access === "private" && (old?.access !== "private" || opts?.rotateToken)
          ? `ibp_${++seq}`
          : undefined;
      const p: SDK.PublicPort = {
        port,
        name: opts?.name ?? `Port ${port}`,
        protocol: "http",
        access,
        url: `https://${port}-${this.sandboxId}.preview.test`,
        createdAt: new Date(),
        token,
      };
      this.published.set(port, p);
      return p;
    },
    list: async (): Promise<SDK.PublicPort[]> =>
      [...this.published.values()].map(
        ({ token: _token, tokenUrl: _url, ...p }) => p
      ),
    unpublish: async (port: number) => this.published.delete(port),
  } satisfies Pick<SDK.Ports, "publish" | "list" | "unpublish">;
  readonly mem: DriverHandle;
  readonly opts: SDK.SandboxOpts;
  constructor(mem: DriverHandle, opts: SDK.SandboxOpts) {
    this.mem = mem;
    this.opts = opts;
  }
  getInfo: SDK.Sandbox["getInfo"] = async () => {
    if (!machines.has(this.sandboxId))
      throw new real.InstaboxError("not found", { status: 404 });
    const now = new Date().toISOString();
    const machine: SDK.Machine = {
      id: this.sandboxId,
      name: this.opts.name ?? this.sandboxId,
      state: this.state,
      desiredState: this.state,
      revision: 1,
      operationId: null,
      template: { id: "agent-browser", version: "1", digest: "sha256:test" },
      spec: {
        vcpus: this.opts.vcpus ?? 4,
        memMiB: this.opts.memMiB ?? 8192,
        persistentDiskGiB: this.opts.diskGiB ?? 20,
      },
      storage: {
        sizeGiB: 20,
        mountPath: "/data",
        persistent: true,
        synced: true,
      },
      runtime: { ready: true },
      createdAt: now,
      updatedAt: now,
    };
    return {
      sandboxId: this.sandboxId,
      name: machine.name,
      templateId: "agent-browser",
      metadata: this.opts.metadata ?? {},
      vault: this.opts.vault ?? true,
      state: this.state,
      startedAt: new Date(now),
      machine,
      autoSuspendMs: this.opts.autoSuspendMs,
    };
  };
  pause: SDK.Sandbox["pause"] = async () => {
    this.state = "suspended";
    await this.mem.pause!(ctx());
  };
  resume: SDK.Sandbox["resume"] = async () => {
    this.state = "running";
    await this.mem.resume!(ctx());
  };
  stop: SDK.Sandbox["stop"] = async () => {
    this.state = "stopped";
    await this.mem.stop!(ctx());
  };
  kill: SDK.Sandbox["kill"] = async () => {
    record("kill", this.sandboxId);
    await this.mem.destroy(ctx());
    return machines.delete(this.sandboxId);
  };
  getMetrics: SDK.Sandbox["getMetrics"] = async () => [
    {
      timestamp: new Date(),
      cpuUsedPct: 12,
      cpuCount: 4,
      memUsed: 1024 ** 2,
      memTotal: 8192 * 1024 ** 2,
      diskTotal: 36 * 1024 ** 3,
    },
  ];
  createSnapshot: SDK.Sandbox["createSnapshot"] = async (opts) => {
    record("createSnapshot", opts);
    const memSnap = await this.mem.snapshot!({}, ctx());
    const snapshot: SDK.Snapshot = {
      id: `sn-${++seq}`,
      name: opts.name,
      sourceMachineId: this.sandboxId,
      sourceSnapshotSeq: 1,
      template: { id: "agent-browser", version: "1", digest: "sha256:test" },
      rootSizeBytes: 0,
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    snapshots.set(snapshot.id, { snapshot, memId: memSnap.id });
    return snapshot;
  };
  sshCredentials: SDK.Sandbox["sshCredentials"] = async (key) => {
    record("sshCredentials", key);
    return {
      host: "ssh.test",
      port: 22,
      username: this.sandboxId,
      certificate: "ssh-rsa-cert-v01@openssh.com certificate",
      knownHostsLine: "@cert-authority ssh.test ssh-rsa ca",
      expiresAt: new Date(Date.now() + 3_600_000),
      connectionId: "c1",
    };
  };
}

// Each fake instance implements the SDK methods we use with their real signatures.
// Private fields prevent implementing the SDK's nominal class itself.
vi.mock("@insforge/instabox-sdk", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@insforge/instabox-sdk")>();
  return {
    ...actual,
    Sandbox: {
      async create(a?: string | SDK.SandboxOpts, b?: SDK.SandboxOpts) {
        const opts = (typeof a === "string" ? b : a) ?? {};
        record("Sandbox.create", {
          source: typeof a === "string" ? a : undefined,
          opts,
        });
        if (failCreate && --failCreate === 0)
          throw new actual.InstaboxError("create failed", { status: 503 });
        const snap = typeof a === "string" ? snapshots.get(a) : undefined;
        const mem = await backend.create(
          snap ? { fromSnapshot: snap.memId } : {},
          ctx()
        );
        const sb = new FakeSandbox(mem, opts);
        machines.set(sb.sandboxId, sb);
        return sb;
      },
      async connect(id: string, opts?: SDK.SandboxConnectOpts) {
        record("Sandbox.connect", { id, opts });
        const sb = machines.get(id);
        if (!sb) throw new actual.InstaboxError("not found", { status: 404 });
        if (opts?.resume !== false) await sb.resume();
        return sb;
      },
      async list(opts?: SDK.SandboxListOpts) {
        record("Sandbox.list", opts);
        if (opts?.apiKey === "bad")
          throw new actual.InstaboxAuthError("bad key", { status: 401 });
        return Promise.all([...machines.values()].map((m) => m.getInfo()));
      },
      async listSnapshots(_opts?: SDK.ConnectionOptions) {
        return [...snapshots.values()].map((s) => s.snapshot);
      },
      async deleteSnapshot(id: string, _opts?: SDK.ConnectionOptions) {
        record("deleteSnapshot", id);
        return snapshots.delete(id);
      },
    },
  };
});

beforeEach(() => {
  machines.clear();
  snapshots.clear();
  calls.length = 0;
  failCreate = 0;
});
const provider = () => instabox({ apiKey: "test-key" });
async function events(ex: DriverExec): Promise<OutputEvent[]> {
  const out: OutputEvent[] = [];
  for await (const e of ex) out.push(e);
  return out;
}

describe("Instabox offline MiniShell conformance", () => {
  it("passes the full live:true conformance battery offline", async () => {
    const report = await runConformance(provider(), { live: true });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.passed).toBe(true);
    console.info(
      `Instabox offline conformance: ${report.checks.length} passed`
    );
  }, 30_000);
});

describe("Instabox mapping and edge behavior", () => {
  it("maps resources, secrets, labels, idle policy and factory options", async () => {
    await instabox({
      apiKey: "k",
      apiUrl: "https://api.test",
      vault: false,
      queue: true,
    }).create(
      {
        name: "test",
        template: "ci",
        env: { A: "x" },
        metadata: { team: "sdk" },
        resources: {
          vcpus: 8,
          memoryMB: 16_384,
          diskMB: 20_481,
          gpu: "h100",
          gpuCount: 2,
        },
        lifecycle: {
          idleTimeoutMs: 300_000,
          onIdle: "pause",
          autoResume: true,
        },
        secrets: [{ name: "secret", envVar: "TOKEN", value: "s" }],
        network: { mode: "allow-all" },
      },
      ctx()
    );
    expect(callsOf("Sandbox.create")[0]).toMatchObject({
      source: "ci",
      opts: {
        apiKey: "k",
        apiUrl: "https://api.test",
        vault: false,
        queue: true,
        envs: { A: "x", TOKEN: "s" },
        metadata: { team: "sdk" },
        autoSuspendMs: 300_000,
        vcpus: 8,
        memMiB: 16_384,
        diskGiB: 21,
        gpu: "h100:2",
      },
    });
  });
  it.each([
    { region: "us" },
    { resources: { shmMB: 1024 } },
    { resources: { vcpus: 2 } },
    { resources: { gpuCount: 2 } },
    { lifecycle: { maxAgeMs: 1000 } },
    { ttlMs: 1000 },
    { lifecycle: { onIdle: "stop" as const } },
    { lifecycle: { autoResume: false } },
    { lifecycle: { idleTimeoutMs: 123 } },
    { volumes: [{ id: "v", mountPath: "/v" }] },
    { network: { mode: "block-all" as const } },
    { secrets: [{ name: "vaulted" }] },
    { secrets: [{ name: "x", value: "y", mode: "egress" as const }] },
    { templateRef: { id: "x", provider: "other", raw: null } },
    { template: "ci", fromSnapshot: "sn-x" },
  ])("rejects unsupported specs before any SDK call: %j", async (spec) => {
    await expect(
      Promise.resolve(provider().create(spec, ctx()))
    ).rejects.toMatchObject({ code: "Validation" });
    expect(calls).toEqual([]);
  });
  it.each([
    ["creating", "creating"],
    ["starting", "creating"],
    ["resuming", "creating"],
    ["running", "running"],
    ["stopping", "suspending"],
    ["suspending", "suspending"],
    ["suspended", "paused"],
    ["stopped", "stopped"],
    ["deleting", "destroyed"],
    ["deleted", "destroyed"],
    ["error", "error"],
  ] satisfies [SDK.MachineState, string][])(
    "maps live state %s to %s",
    async (state, expected) => {
      expect(mapInstaboxState(state)).toBe(expected);
      const h = await provider().create({}, ctx());
      machines.get(h.id)!.state = state;
      expect((await h.getInfo(ctx())).state).toBe(expected);
    }
  );
  it.each([
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [404, "NotFound"],
    [409, "Conflict"],
    [429, "QuotaExceeded"],
    [402, "QuotaExceeded"],
    [408, "Timeout"],
    [504, "Timeout"],
    [400, "Validation"],
  ])("maps status %s", (status, expected) => {
    expect(
      mapInstaboxError(
        new real.InstaboxError("failure", { status: Number(status) })
      )?.code
    ).toBe(expected);
  });
  it("maps plan limits, timeout subclasses, aborts and retired options", () => {
    expect(
      mapInstaboxError(
        new real.InstaboxQuotaError("plan", {
          status: 403,
          code: "template_not_allowed",
        })
      )!
    ).toMatchObject({ code: "QuotaExceeded", retryable: false });
    expect(
      mapInstaboxError(
        new real.InstaboxQuotaError("size", {
          status: 400,
          code: "spec_not_allowed",
        })
      )!
    ).toMatchObject({ code: "QuotaExceeded", retryable: false });
    expect(
      mapInstaboxError(
        new real.InstaboxQuotaError("busy", {
          status: 403,
          code: "concurrency_limit",
        })
      )!
    ).toMatchObject({ code: "QuotaExceeded", retryable: true });
    expect(
      mapInstaboxError(new real.InstaboxQuotaError("slow", { status: 429 }))!
    ).toMatchObject({ code: "QuotaExceeded", retryable: true });
    expect(mapInstaboxError(new real.InstaboxTimeoutError("late"))?.code).toBe(
      "Timeout"
    );
    expect(
      mapInstaboxError(new real.InstaboxError("abort", { code: "aborted" }))
        ?.aborted
    ).toBe(true);
    expect(
      mapInstaboxError(
        new real.InstaboxError("removed", { code: "retired_option" })
      )?.code
    ).toBe("Validation");
    expect(mapInstaboxError(new Error("unrelated"))).toBeUndefined();
  });
  it("connect never implicitly resumes and getInfo stays live", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    await h.pause!(ctx());
    const connected = await p.connect(h.id, ctx());
    expect((await connected.getInfo(ctx())).state).toBe("paused");
    expect(callsOf("Sandbox.connect")[0]).toMatchObject({
      opts: { resume: false },
    });
  });
  it("lists all SDK rows then applies metadata, state and limit together", async () => {
    const p = provider();
    await p.create({ metadata: { team: "other" } }, ctx());
    const a = await p.create({ metadata: { team: "sdk" } }, ctx());
    await a.pause!(ctx());
    const b = await p.create({ metadata: { team: "sdk" } }, ctx());
    const out = [];
    for await (const row of p.list!(
      { metadata: { team: "sdk" }, state: "running", limit: 1 },
      ctx()
    ))
      out.push(row.id);
    expect(out).toEqual([b.id]);
    expect(callsOf("Sandbox.list").at(-1)).toMatchObject({
      metadata: { team: "sdk" },
    });
    const zero = [];
    for await (const row of p.list!({ limit: 0 }, ctx())) zero.push(row);
    expect(zero).toEqual([]);
  });
  it("verify only lists and rejects invalid credentials", async () => {
    await provider().verify!(ctx());
    expect(callsOf("Sandbox.create")).toEqual([]);
    await expect(
      Promise.resolve(instabox({ apiKey: "bad" }).verify!(ctx()))
    ).rejects.toThrow("bad key");
  });
  it("foreground preserves stderr, nonzero exits, binary stdin and cwd/env", async () => {
    const h = await provider().create({}, ctx());
    expect(
      await events(
        h.exec(
          "echo out; echo err >&2; exit 3",
          { cwd: "/tmp", env: { A: "x" }, timeoutMs: 1000 },
          ctx()
        )
      )
    ).toEqual([
      { type: "stdout", data: "out\n" },
      { type: "stderr", data: "err\n" },
      { type: "exit", exitCode: 3 },
    ]);
    expect(callsOf("commands.run").at(-1)).toMatchObject({
      opts: { cwd: "/tmp", envs: { A: "x" }, timeoutMs: 1000 },
    });
    expect(
      await events(
        h.exec("cat", { stdin: new TextEncoder().encode("stdin") }, ctx())
      )
    ).toContainEqual({ type: "stdout", data: "stdin" });
  });
  it("public client uses native stdin and pipes background input via the shell", async () => {
    const client = createSandboxClient({ provider: provider() });
    const sb = await client.create();
    const result = await sb.commands.run("cat", { stdin: "native input" });
    expect(result.stdout).toBe("native input");
    expect(callsOf("commands.run").at(-1)).toMatchObject({
      cmd: "cat",
      opts: { stdin: "native input" },
    });
    const job = await sb.commands.spawn("cat", { stdin: "piped input" });
    const done = await job.wait();
    expect(done.stdout).toBe("piped input");
    const last = callsOf("commands.run").at(-1) as {
      cmd: string;
      opts: SDK.CommandOptions;
    };
    expect(last.opts).toMatchObject({ background: true });
    expect(last.opts.stdin).toBeUndefined();
    expect(last.cmd).toContain("base64 -d");
  });
  it("background merges both streams, emits a nonzero exit and pipes stdin", async () => {
    const h = await provider().create({}, ctx());
    const job = await h.spawn!("echo out; echo err >&2; exit 7", {}, ctx());
    const out = await events(job);
    expect(out.filter((e) => e.type === "stderr")).toEqual([]);
    expect(
      out
        .filter((e) => e.type === "stdout")
        .map((e) => e.data)
        .join("")
    ).toBe("out\nerr\n");
    expect(out.at(-1)).toEqual({ type: "exit", exitCode: 7 });
    const piped = await h.spawn!(
      "cat",
      { stdin: new Uint8Array([104, 105]) },
      ctx()
    );
    expect(await events(piped)).toContainEqual({ type: "stdout", data: "hi" });
    await expect(job.kill("SIGKILL")).rejects.toThrow(/SIGTERM/);
  });
  it("background wait gets the deadline and abort kills its process group", async () => {
    const h = await provider().create({}, ctx());
    const ac = new AbortController();
    const job = await h.spawn!(
      "sleep 30",
      { timeoutMs: 1000, signal: ac.signal },
      ctx()
    );
    expect(callsOf("job.wait").at(-1)).toMatchObject({
      timeoutMs: 1000,
      signal: ac.signal,
    });
    ac.abort();
    await expect(events(job)).rejects.toMatchObject({ aborted: true });
    expect(callsOf("job.kill")).toHaveLength(1);
  });
  it("fork keeps Vault disabled even after connecting through a default factory", async () => {
    const owner = await instabox({ vault: false }).create({}, ctx());
    const reconnected = await provider().connect(owner.id, ctx());
    await reconnected.fork!(1, ctx());
    expect(callsOf("Sandbox.create").at(-1)).toMatchObject({
      opts: { vault: false },
    });
  });
  it("pre-aborted commands have no side effects", async () => {
    const h = await provider().create({}, ctx());
    const ac = new AbortController();
    ac.abort();
    await expect(
      events(h.exec("touch /tmp/side-effect", {}, ctx({ signal: ac.signal })))
    ).rejects.toMatchObject({ aborted: true });
    expect(callsOf("commands.run")).toEqual([]);
  });
  it("streams binary files larger than the SDK default read cap", async () => {
    const h = await provider().create({}, ctx());
    const bytes = new Uint8Array(11 * 1024 ** 2).fill(255);
    bytes[0] = 0;
    await h.upload!(
      "/tmp/large",
      new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      ctx()
    );
    expect(
      Buffer.from(await h.readFile("/tmp/large", ctx())).equals(bytes)
    ).toBe(true);
    expect(
      Buffer.from(
        await new Response(await h.download!("/tmp/large", ctx())).arrayBuffer()
      ).equals(bytes)
    ).toBe(true);
  });
  it("preserves private preview tokens at creation and never rotates missing tokens", async () => {
    const client = createSandboxClient({ provider: provider() });
    const sb = await client.create({
      ports: [3000],
      previewVisibility: "private",
    });
    const p = await sb.ports!.expose(3000);
    expect(p.auth?.type).toBe("query");
    expect(browserUrl(p, { protocol: "ws" })).toContain("_token=ibp_");
    expect(callsOf("ports.publish")).toHaveLength(1);
    const other = await client.connect(sb.id);
    await expect(
      other.ports!.expose(3000, { visibility: "private" })
    ).rejects.toMatchObject({ code: "Conflict" });
    await other.ports!.unexpose(3000);
    expect(
      (await other.ports!.expose(3000, { visibility: "private" })).auth?.type
    ).toBe("query");
  });
  it("snapshot creation/fromSnapshot/templateRef maps to SDK source and rejects memory", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    const snap = await h.snapshot!({ name: "base" }, ctx());
    expect(snap.includesMemory).toBe(false);
    await p.create({ fromSnapshot: snap.id }, ctx());
    expect(callsOf("Sandbox.create").at(-1)).toMatchObject({ source: snap.id });
    await p.create(
      { templateRef: { id: snap.id, provider: "instabox", raw: null } },
      ctx()
    );
    expect(callsOf("Sandbox.create").at(-1)).toMatchObject({ source: snap.id });
    await expect(
      Promise.resolve(h.snapshot!({ mode: "memory" }, ctx()))
    ).rejects.toThrow(/filesystem/);
  });
  it("failed fork cleans children and temporary snapshot", async () => {
    const h = await provider().create({}, ctx());
    failCreate = 2;
    await expect(Promise.resolve(h.fork!(3, ctx()))).rejects.toThrow(
      "create failed"
    );
    expect([...machines.keys()]).toEqual([h.id]);
    expect(snapshots.size).toBe(0);
  });
  it("fork preserves metadata/env/size and uses distinct child retry keys", async () => {
    const h = await provider().create(
      {
        metadata: { team: "sdk" },
        env: { A: "value" },
        resources: { vcpus: 8, memoryMB: 16_384 },
      },
      ctx()
    );
    const children = await h.fork!(2, ctx({ idempotencyKey: "parent-key" }));
    expect(children[0]!.id).not.toBe(children[1]!.id);
    const boots = callsOf("Sandbox.create").slice(-2);
    expect(boots[0]).toMatchObject({
      opts: {
        metadata: { team: "sdk" },
        envs: { A: "value" },
        vcpus: 8,
        memMiB: 16_384,
      },
    });
    expect(snapshots.size).toBe(0);
  });
  it("returns useful SSH key, certificate, host trust and metrics units", async () => {
    const h = await provider().create({}, ctx());
    const ssh = await h.createSsh!(ctx());
    expect(ssh.privateKey).toContain("BEGIN RSA PRIVATE KEY");
    expect(ssh.certificate).toContain("cert-v01");
    expect(ssh.knownHosts).toContain("@cert-authority");
    expect(callsOf("sshCredentials")[0]).toMatch(/^ssh-rsa /);
    expect(await h.getMetrics!(ctx())).toMatchObject({
      cpuPercent: 12,
      memoryUsedMB: 1,
      memoryTotalMB: 8192,
      diskTotalMB: 36 * 1024,
    });
  });
  it("deletes machines and makes a second destroy harmless", async () => {
    const h = await provider().create({}, ctx());
    await h.destroy(ctx());
    await h.destroy(ctx());
    expect(machines.size).toBe(0);
    expect(callsOf("kill")).toHaveLength(2);
  });
  it("uses a stable create body/name and overrides only machine-create idempotency", async () => {
    const requests: Request[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return new Response("{}");
    };
    const p = provider();
    const callCtx = ctx({ fetch: fetcher, idempotencyKey: "core-key" });
    await p.create({}, callCtx);
    await p.create({}, callCtx);
    const [a, b] = callsOf("Sandbox.create");
    expect(a).toMatchObject({
      opts: { name: expect.stringMatching(/^sbox-/) },
    });
    expect(a).toMatchObject({
      opts: { name: (b as { opts: SDK.SandboxOpts }).opts.name },
    });
    const opts = (a as { opts: SDK.SandboxOpts }).opts;
    await opts.fetch!("https://api.instabox.sh/v1/machines", {
      method: "POST",
      headers: { "Idempotency-Key": "sdk-random" },
    });
    await opts.fetch!("https://api.instabox.sh/v1/machines/m1/snapshots", {
      method: "POST",
      headers: { "Idempotency-Key": "other" },
    });
    await opts.fetch!("https://proxy.test/instabox/v1/machines", {
      method: "POST",
      headers: { "Idempotency-Key": "sdk-random" },
    });
    expect(requests.map((r) => r.headers.get("Idempotency-Key"))).toEqual([
      "core-key",
      "other",
      "core-key",
    ]);
  });
  it("declares the create contract the mapping implements", () => {
    const flags = provider().flags;
    expect(flags.idempotency).toBe("exact");
    expect(flags.sizes).toBeUndefined();
    expect(flags.specSupport).toMatchObject({
      diskMB: "approximate",
      maxAgeMs: "rejected",
      shmMB: "rejected",
    });
    // Each "rejected" field really throws before any SDK call.
    expect(() =>
      toInstaboxOptions({ lifecycle: { maxAgeMs: 60_000 } })
    ).toThrow(SandboxError);
    expect(() => toInstaboxOptions({ resources: { shmMB: 64 } })).toThrow(
      SandboxError
    );
    expect(toInstaboxOptions({ resources: { diskMB: 1500 } }).diskGiB).toBe(2);
  });
  it("validates mapping without SDK load", () => {
    expect(toInstaboxOptions({})).toMatchObject({ envs: {} });
  });
});
