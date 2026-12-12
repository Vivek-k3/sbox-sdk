/**
 * Offline tests for the Isorun adapter. `FakeIsorun` is an in-memory copy of
 * the REST API (https://docs.isorun.ai/api-reference) served through an
 * injected `fetch`: the same paths, methods, bearer auth, snake_case JSON
 * bodies and `{ "error": "..." }` envelopes. Shapes the reference leaves out
 * (list, get, fork, snapshot, restore, file routes) follow the official SDK
 * (https://github.com/isorun/sdk, `src/index.ts` and its tests). Each sandbox
 * runs on the in-memory provider's MiniShell, so exit codes, stderr, sleeps
 * and files are real.
 *
 * Two behaviours are assumptions, not documented by Isorun: a command past its
 * `timeout` answers exit code 124, and the shell sources the adapter's env file
 * (MiniShell has no `.` builtin, so the fake reads the file itself).
 */
import { describe, expect, it } from "vitest";

import type {
  CallContext,
  DriverHandle,
  OutputEvent,
  SnapshotRef,
} from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import type { MemoryRaw } from "../memory/index.js";
import { IsorunClient } from "./client.js";
import {
  apiUrlFromKey,
  assertPinnedImage,
  ENV_FILE,
  ENV_PREFIX,
  envFileContent,
  ISORUN_CAPS,
  IsorunApiError,
  isorun,
  mapIsorunError,
  mapIsorunStatus,
  regionFromKey,
  toCreateNetwork,
} from "./index.js";
import type { IsorunOptions, IsorunRun } from "./index.js";

const KEY = "isorun_live_us_k3y_t3st";
const API = "https://run-us.isorun.ai";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: Headers;
}

interface FakeRun {
  run: Required<Pick<IsorunRun, "id" | "status">> & IsorunRun;
  box: DriverHandle<MemoryRaw>;
}

const err = (status: number, error: string, headers?: HeadersInit) =>
  Response.json({ error }, { headers, status });
const json = (obj: unknown, status = 200) => Response.json(obj, { status });

/** Parse the adapter's env file (`export K='v'` lines). */
function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^export ([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) {
      env[m[1]!] = m[2]!.slice(1, -1).replaceAll(`'\\''`, "'");
    }
  }
  return env;
}

class FakeIsorun {
  readonly mem = memory({ idPrefix: "mem" });
  readonly runs = new Map<string, FakeRun>();
  readonly snapshots = new Map<
    string,
    { ref: SnapshotRef; run_id: string; created_at: string }
  >();
  readonly requests: Recorded[] = [];
  readonly ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
  /** Answer the next exec without an `exit_code`. */
  execNoExitCode = false;
  /** Answer downloads of missing files with this status (Isorun leaves it open). */
  missingFileStatus = 404;
  /** Return this many fewer fork children than asked. */
  forkShort = 0;
  /** Answer list as a flat array instead of `{ runs }`. */
  flatList = false;
  #n = 0;

  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url
    );
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    const body =
      typeof raw === "string" &&
      headers.get("content-type") === "application/json"
        ? JSON.parse(raw)
        : raw;
    this.requests.push({
      body,
      headers,
      method,
      path: url.pathname,
      query: url.searchParams,
    });
    const signal = init?.signal ?? undefined;
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("aborted", "AbortError"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true }
      );
      if (url.origin !== API) {
        resolve(err(404, "not found"));
        return;
      }
      if (headers.get("authorization") !== `Bearer ${KEY}`) {
        resolve(err(401, "invalid api key"));
        return;
      }
      this.route(method, url.pathname, url.searchParams, body, signal)
        .then(resolve)
        .catch(reject);
    });
  };

  async newRun(body: any, box?: DriverHandle<MemoryRaw>): Promise<FakeRun> {
    const id = `run${String(++this.#n).padStart(16, "0")}`;
    const b = box ?? (await this.mem.create({}, this.ctx));
    const fr: FakeRun = {
      box: b,
      run: {
        create_ms: 9,
        created_at: "2026-12-12T10:00:00Z",
        disk_mib: body.disk_mib ?? 4096,
        id,
        image: body.image ?? "node:22-slim",
        mem_mib: body.mem_mib ?? 1024,
        region: "us",
        status: "running",
        vcpus: body.vcpus ?? 1,
      },
    };
    this.runs.set(id, fr);
    return fr;
  }

  async route(
    method: string,
    p: string,
    q: URLSearchParams,
    body: any,
    signal: AbortSignal | undefined
  ): Promise<Response> {
    let m: RegExpMatchArray | null;
    if (p === "/v1/runs" && method === "POST") {
      if (/:(latest|lts|stable)$/.test(body.image ?? "")) {
        return err(400, "floating tags are rejected");
      }
      if (body.network && body.network_profile) {
        return err(400, "network and network_profile are mutually exclusive");
      }
      return json((await this.newRun(body)).run);
    }
    if (p === "/v1/runs" && method === "GET") {
      const runs = [...this.runs.values()]
        .filter((r) => r.run.status !== "destroyed")
        .map((r) => r.run);
      return json(this.flatList ? runs : { runs });
    }
    if (p === "/v1/runs/restore" && method === "POST") {
      const snap = this.snapshots.get(body.snapshot_id);
      if (!snap) {
        return err(404, "snapshot not found");
      }
      const box = await this.mem.create(
        { fromSnapshot: snap.ref.id },
        this.ctx
      );
      return json((await this.newRun({}, box)).run);
    }
    if (p === "/v1/snapshots" && method === "GET") {
      return json({
        snapshots: [...this.snapshots].map(([id, s]) => ({
          created_at: s.created_at,
          id,
          run_id: s.run_id,
          size_bytes: 2048,
        })),
      });
    }
    if ((m = p.match(/^\/v1\/snapshots\/([^/]+)$/)) && method === "DELETE") {
      return this.snapshots.delete(decodeURIComponent(m[1]!))
        ? json({})
        : err(404, "snapshot not found");
    }
    if ((m = p.match(/^\/v1\/runs\/([^/]+)(?:\/(.+))?$/))) {
      const fr = this.runs.get(decodeURIComponent(m[1]!));
      if (!fr || fr.run.status === "destroyed") {
        return err(404, "not found");
      }
      return this.runRoute(fr, method, m[2] ?? "", q, body, signal);
    }
    return err(404, `unexpected ${method} ${p}`);
  }

  async runRoute(
    fr: FakeRun,
    method: string,
    action: string,
    q: URLSearchParams,
    body: any,
    signal: AbortSignal | undefined
  ): Promise<Response> {
    const { box, run } = fr;
    const live = () =>
      run.status === "hibernated" ? err(409, "sandbox is hibernated") : null;
    if (action.startsWith("proxy/")) {
      return new Response(`proxied ${action}`);
    }
    switch (`${method} ${action}`) {
      case "GET ": {
        return json(run);
      }
      case "DELETE ": {
        await box.destroy(this.ctx);
        run.status = "destroyed";
        return json({
          cost_cents: 0.0007,
          cpu_ms: 48,
          mem_peak_bytes: 48_926_720,
          status: "destroyed",
          uptime_ms: 59_000,
        });
      }
      case "PATCH ": {
        return json({});
      }
      case "POST hibernate": {
        run.status = "hibernated";
        return json({});
      }
      case "POST resume": {
        run.status = "running";
        return json({});
      }
      case "POST exec": {
        return live() ?? this.exec(fr, body, signal);
      }
      case "POST fork": {
        const children = await box.fork!(body.count, this.ctx);
        const forks = [];
        for (const child of children.slice(
          0,
          children.length - this.forkShort
        )) {
          forks.push((await this.newRun({ image: run.image }, child)).run);
        }
        return json({ forks });
      }
      case "POST snapshot": {
        const ref = await box.snapshot!({}, this.ctx);
        const id = `snap_${++this.#n}`;
        this.snapshots.set(id, {
          created_at: "2026-12-12T10:05:00Z",
          ref,
          run_id: run.id,
        });
        return json({
          created_at: "2026-12-12T10:05:00Z",
          run_id: run.id,
          size_bytes: 2048,
          snapshot_id: id,
        });
      }
      case "POST files/upload": {
        await box.writeFile(
          q.get("path")!,
          new Uint8Array(body as Uint8Array),
          this.ctx
        );
        return json({});
      }
      case "GET files/download": {
        try {
          return new Response(
            (await box.readFile(q.get("path")!, this.ctx)) as BodyInit,
            { headers: { "content-type": "application/octet-stream" } }
          );
        } catch {
          return err(this.missingFileStatus, "no such file");
        }
      }
      default: {
        return err(404, `unexpected ${method} ${action}`);
      }
    }
  }

  async exec(
    fr: FakeRun,
    body: { command: string; timeout: number },
    signal: AbortSignal | undefined
  ): Promise<Response> {
    let cmd = body.command;
    let env: Record<string, string> = {};
    if (cmd.startsWith(ENV_PREFIX)) {
      cmd = cmd.slice(ENV_PREFIX.length);
      try {
        env = parseEnvFile(
          new TextDecoder().decode(await fr.box.readFile(ENV_FILE, this.ctx))
        );
      } catch {
        /* no env file */
      }
    }
    const proc = fr.box.exec(cmd, { env }, this.ctx);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void proc.kill();
    }, body.timeout * 1000);
    signal?.addEventListener("abort", () => void proc.kill(), { once: true });
    let stdout = "";
    let stderr = "";
    let code = -1;
    try {
      for await (const ev of proc as AsyncIterable<OutputEvent>) {
        if (ev.type === "stdout") {
          stdout += ev.data;
        } else if (ev.type === "stderr") {
          stderr += ev.data;
        } else {
          code = ev.exitCode;
        }
      }
    } finally {
      clearTimeout(timer);
    }
    if (this.execNoExitCode) {
      this.execNoExitCode = false;
      return json({ stderr, stdout });
    }
    return json({ exit_code: timedOut ? 124 : code, stderr, stdout });
  }
}

const make = (fake: FakeIsorun, extra: IsorunOptions = {}) =>
  isorun({ apiKey: KEY, fetch: fake.fetch, ...extra });

const clientFor = (fake: FakeIsorun, extra: IsorunOptions = {}) =>
  createSandboxClient({ provider: make(fake, extra), telemetry: false });

const creates = (fake: FakeIsorun) =>
  fake.requests
    .filter((r) => r.method === "POST" && r.path === "/v1/runs")
    .map((r) => r.body);

const execs = (fake: FakeIsorun) =>
  fake.requests
    .filter((r) => r.method === "POST" && r.path.endsWith("/exec"))
    .map((r) => r.body as { command: string; timeout: number });

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (error) {
    return error instanceof SandboxError ? error.code : String(error);
  }
}

describe("isorun adapter (offline)", () => {
  it("declares truthful capabilities and flags", () => {
    const p = isorun({ apiKey: KEY });
    expect(p.name).toBe("isorun");
    expect(p.capabilities).toBe(ISORUN_CAPS);
    const native = Object.entries(p.capabilities)
      .filter(([, v]) => v === "native")
      .map(([k]) => k)
      .toSorted();
    expect(native).toEqual([
      "exposePort",
      "filesUpload",
      "fork",
      "list",
      "pause",
      "privatePreview",
      "proxiedFetch",
      "setTimeout",
      "snapshot",
    ]);
    expect(Object.values(p.capabilities)).not.toContain("emulated");
    expect(p.flags.perCommandEnvCwd).toBe(false);
    expect(p.flags.exitCodeNative).toBe(true);
    expect(p.flags.preservesMemoryOnPause).toBe(true);
    expect(p.flags.previewBrowserAuth).toBe(false);
    expect(p.flags.idempotency).toBe("none");
    expect(p.flags.specSupport?.maxAgeMs).toBe("rejected");
    expect(p.templates).toBeUndefined();
    expect(p.volumes).toBeUndefined();
  });

  it("passes the offline conformance suite through the fake API", async () => {
    const fake = new FakeIsorun();
    const report = await runConformance(make(fake), {
      live: true,
      // Isorun sandboxes have no labels, so the checks that read metadata
      // back can't apply. Running state and listing are covered below.
      skip: [
        "lifecycle: getInfo reports live running state",
        "client: list honors capability and filter",
        "client: getOrCreate returns the same sandbox by name",
        "lifecycle: destroyed sandbox is not listed as running",
      ],
      workdir: "/tmp",
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "exec: timeoutMs rejects with Timeout",
        "exec: kill() ends a running command",
        "files: 5 MB binary round-trip",
        "ports: private preview carries auth",
        "snapshots: create returns a ref",
        "fork: clone sees parent files",
        "lifecycle: pause/resume keeps files",
      ])
    );
    expect(report.checks.length).toBe(29);
  }, 60_000);

  it("maps a rich spec onto the create request", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake, { credentials: { openai: "sk-test" } });
    const sb = await client.create({
      env: { A: "it's" },
      lifecycle: { idleTimeoutMs: 1500, onIdle: "destroy" },
      metadata: { team: "x" },
      network: {
        cidrs: ["10.0.0.0/8"],
        deny: { domains: ["evil.example"] },
        domains: ["pypi.org"],
        mode: "allow-list",
      },
      ports: [3000],
      region: "us",
      resources: { diskMB: 8192, memoryMB: 2048, vcpus: 2 },
      secrets: [{ envVar: "TOKEN", name: "tok", value: "s3cret" }],
      template: "python:3.12-slim",
    });
    expect(creates(fake)).toEqual([
      {
        credentials: { openai: "sk-test" },
        disk_mib: 8192,
        image: "python:3.12-slim",
        mem_mib: 2048,
        network: {
          allow: ["pypi.org", "10.0.0.0/8"],
          deny: ["0.0.0.0/0", "evil.example"],
        },
        timeout: 2,
        vcpus: 2,
      },
    ]);
    const upload = fake.requests.find((r) => r.path.endsWith("/files/upload"));
    expect(upload?.query.get("path")).toBe(ENV_FILE);
    expect(upload?.headers.get("content-type")).toBe(
      "application/octet-stream"
    );
    expect(new TextDecoder().decode(upload?.body as Uint8Array)).toBe(
      "export A='it'\\''s'\nexport TOKEN='s3cret'\n"
    );
    const r = await sb.commands.run('echo "$A $TOKEN"');
    expect(r.stdout.trim()).toBe("it's s3cret");
    expect(execs(fake).at(-1)?.command.startsWith(ENV_PREFIX)).toBe(true);
    // The values travel in the file, not in the command line.
    expect(execs(fake).at(-1)?.command).not.toContain("s3cret");
    const info = await sb.getInfo();
    expect(info.state).toBe("running");
    expect(info.metadata).toEqual({});
    await sb.destroy();
  });

  it("sends the default image and no env prefix for a plain sandbox", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    expect(creates(fake)).toEqual([{ image: "node:22-slim" }]);
    await sb.commands.run("echo hi");
    expect(execs(fake).at(-1)).toEqual({ command: "echo hi", timeout: 600 });
    const again = await clientFor(fake).connect(sb.id);
    await again.commands.run("echo hi");
    // A reconnected handle can't know whether the env file exists.
    expect(execs(fake).at(-1)?.command).toBe(`${ENV_PREFIX}echo hi`);
    await sb.destroy();
  });

  it("keeps sandbox env across connect and fork", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake);
    const sb = await client.create({ env: { GREETING: "hello" } });
    const again = await client.connect(sb.id);
    expect((await again.commands.run("echo $GREETING")).stdout.trim()).toBe(
      "hello"
    );
    const [child] = await sb.fork();
    expect((await child!.commands.run("echo $GREETING")).stdout.trim()).toBe(
      "hello"
    );
  });

  it("rejects what Isorun cannot honor before any request", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake);
    const bad = [
      { name: "box" },
      { volumes: [{ id: "v", mountPath: "/data" }] },
      { resources: { gpu: "H100" } },
      { resources: { shmMB: 1024 } },
      { lifecycle: { maxAgeMs: 60_000 } },
      { lifecycle: { onIdle: "pause" as const } },
      { lifecycle: { autoResume: true } },
      { region: "eu" },
      { template: "python:latest" },
      {
        network: {
          inject: [{ domains: ["x"], headers: {} }],
          mode: "allow-all" as const,
        },
      },
      { secrets: [{ mode: "egress" as const, name: "openai", value: "k" }] },
      { secrets: [{ name: "NO_VALUE" }] },
      { env: { "A;B": "x" } },
      { fromSnapshot: "snap_1", resources: { vcpus: 2 } },
      { fromSnapshot: "snap_1", network: { mode: "block-all" as const } },
    ];
    for (const spec of bad) {
      expect(await codeOf(client.create(spec)), JSON.stringify(spec)).toBe(
        "Validation"
      );
    }
    expect(creates(fake)).toEqual([]);
  });

  it("rejects a per-command user", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    expect(await codeOf(sb.commands.run("id", { user: "root" }))).toBe(
      "Validation"
    );
  });

  it("maps egress policies onto network and network_profile", () => {
    expect(toCreateNetwork({ mode: "allow-all" })).toEqual({});
    expect(
      toCreateNetwork({
        deny: { cidrs: ["169.254.169.254"] },
        mode: "allow-all",
      })
    ).toEqual({ network: { deny: ["169.254.169.254"] } });
    expect(toCreateNetwork({ mode: "block-all" })).toEqual({
      network_profile: "locked-down",
    });
    expect(toCreateNetwork({ domains: [], mode: "allow-list" })).toEqual({
      network_profile: "locked-down",
    });
    expect(
      toCreateNetwork({ domains: ["*.openai.com"], mode: "allow-list" })
    ).toEqual({ network: { allow: ["*.openai.com"], deny: ["0.0.0.0/0"] } });
  });

  it("derives the runner from the key's region", async () => {
    expect(apiUrlFromKey("isorun_live_us_abc_def")).toBe(
      "https://run-us.isorun.ai"
    );
    expect(apiUrlFromKey("isorun_live_eu_abc")).toBe(
      "https://run-eu.isorun.ai"
    );
    expect(apiUrlFromKey("sk-other")).toBeUndefined();
    expect(regionFromKey("isorun_live_eu_abc")).toBe("eu");

    const fake = new FakeIsorun();
    const noRegion = createSandboxClient({
      provider: isorun({ apiKey: "not-an-isorun-key", fetch: fake.fetch }),
      telemetry: false,
    });
    expect(await codeOf(noRegion.create())).toBe("Validation");

    const seen: string[] = [];
    const explicit = createSandboxClient({
      provider: isorun({
        apiKey: KEY,
        apiUrl: "runner.example.test",
        fetch: async (input) => {
          seen.push(String(input));
          return Response.json({ runs: [] });
        },
      }),
      telemetry: false,
    });
    expect((await explicit.verify()).ok).toBe(true);
    expect(seen).toEqual(["https://runner.example.test/v1/runs"]);
  });

  it("needs an API key", async () => {
    const prev = process.env.ISORUN_API_KEY;
    delete process.env.ISORUN_API_KEY;
    try {
      const client = createSandboxClient({
        provider: isorun({ fetch: new FakeIsorun().fetch }),
        telemetry: false,
      });
      expect(await codeOf(client.create())).toBe("Unauthorized");
    } finally {
      if (prev !== undefined) {
        process.env.ISORUN_API_KEY = prev;
      }
    }
  });

  it("maps a bad key to Unauthorized via verify()", async () => {
    const fake = new FakeIsorun();
    const client = createSandboxClient({
      provider: isorun({
        apiKey: "isorun_live_us_wrong_key",
        fetch: fake.fetch,
      }),
      telemetry: false,
    });
    const res = await client.verify();
    expect(res.ok).toBe(false);
    expect(res.ok ? undefined : res.error.code).toBe("Unauthorized");
    expect(creates(fake)).toEqual([]);
  });

  it("sends the command timeout in seconds and maps a timed-out exit", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake, { execTimeoutMs: 90_000 }).create();
    await sb.commands.run("true");
    expect(execs(fake).at(-1)?.timeout).toBe(90);
    await sb.commands.run("true", { timeoutMs: 2500 });
    expect(execs(fake).at(-1)?.timeout).toBe(3);
    const started = Date.now();
    const code = await codeOf(sb.commands.run("sleep 30", { timeoutMs: 400 }));
    expect(code).toBe("Timeout");
    expect(Date.now() - started).toBeLessThan(5000);
    // A fast non-zero exit is data, even with a timeout set.
    expect(
      (await sb.commands.run("exit 3", { timeoutMs: 5000 })).exitCode
    ).toBe(3);
  });

  it("surfaces kill() as an aborted request", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    const h = sb.commands.run("sleep 30");
    setTimeout(() => void h.kill(), 50);
    let caught: unknown;
    try {
      await h;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SandboxError);
    expect((caught as SandboxError).aborted).toBe(true);
    expect((caught as SandboxError).retryable).toBe(false);
  });

  it("fails an exec answered without an exit code", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    fake.execNoExitCode = true;
    expect(await codeOf(sb.commands.run("echo hi"))).toBe("Provider");
  });

  it("round-trips binary files and finds missing ones whatever the status", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await sb.files.write("/tmp/b.bin", bytes);
    expect(await (await sb.files.read("/tmp/b.bin")).bytes()).toEqual(bytes);
    fake.missingFileStatus = 500;
    expect(await codeOf(sb.files.read("/tmp/nope"))).toBe("NotFound");
    expect(execs(fake).at(-1)?.command).toBe("test -e '/tmp/nope'");
  });

  it("hibernates and resumes, and reports the paused state", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    await sb.files.write("/tmp/keep.txt", "kept");
    await sb.pause();
    expect((await sb.getInfo()).state).toBe("paused");
    await sb.resume();
    expect((await sb.getInfo()).state).toBe("running");
    expect(await (await sb.files.read("/tmp/keep.txt")).text()).toBe("kept");
    const paths = fake.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain(`POST /v1/runs/${sb.id}/hibernate`);
    expect(paths).toContain(`POST /v1/runs/${sb.id}/resume`);
  });

  it("resets the auto-destroy timer in seconds", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    await sb.setTimeout(90_500);
    const patch = fake.requests.find((r) => r.method === "PATCH");
    expect(patch?.path).toBe(`/v1/runs/${sb.id}`);
    expect(patch?.body).toEqual({ timeout: 91 });
  });

  it("snapshots, restores into a new sandbox, lists and deletes", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake);
    const sb = await client.create();
    await sb.files.write("/tmp/state.txt", "state-ok");
    const snap = await sb.snapshots!.create();
    expect(snap.id).toMatch(/^snap_/);
    expect(snap.provider).toBe("isorun");
    expect(snap.createdAt?.toISOString()).toBe("2026-12-12T10:05:00.000Z");
    expect((await sb.snapshots!.list()).map((s) => s.id)).toEqual([snap.id]);

    const restored = await client.create({
      env: { AFTER: "1" },
      fromSnapshot: snap.id,
      lifecycle: { idleTimeoutMs: 120_000 },
    });
    expect(restored.id).not.toBe(sb.id);
    const restore = fake.requests.find((r) => r.path === "/v1/runs/restore");
    expect(restore?.body).toEqual({ snapshot_id: snap.id });
    expect(
      fake.requests.find(
        (r) => r.method === "PATCH" && r.path === `/v1/runs/${restored.id}`
      )?.body
    ).toEqual({ timeout: 120 });
    expect(await (await restored.files.read("/tmp/state.txt")).text()).toBe(
      "state-ok"
    );
    expect((await restored.commands.run("echo $AFTER")).stdout.trim()).toBe(
      "1"
    );

    await sb.snapshots!.delete(snap.id);
    expect(await sb.snapshots!.list()).toEqual([]);
  });

  it("forks, and destroys the children when Isorun starts too few", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    await sb.files.write("/tmp/f.txt", "parent");
    const kids = await sb.fork({ count: 2 });
    expect(kids).toHaveLength(2);
    expect(await (await kids[1]!.files.read("/tmp/f.txt")).text()).toBe(
      "parent"
    );
    expect(fake.requests.find((r) => r.path.endsWith("/fork"))?.body).toEqual({
      count: 2,
    });

    fake.forkShort = 1;
    const before = [...fake.runs.values()].filter(
      (r) => r.run.status === "running"
    ).length;
    expect(await codeOf(sb.fork({ count: 2 }))).toBe("Provider");
    const after = [...fake.runs.values()].filter(
      (r) => r.run.status === "running"
    ).length;
    expect(after).toBe(before);
  });

  it("exposes ports through the runner proxy with header auth", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    const p = await sb.ports!.expose(5173);
    expect(p.url).toBe(`${API}/v1/runs/${sb.id}/proxy/5173/`);
    expect(p.wsUrl).toBe(`wss://run-us.isorun.ai/v1/runs/${sb.id}/proxy/5173/`);
    expect(p.auth).toEqual({
      headers: { Authorization: `Bearer ${KEY}` },
      type: "header",
    });
    expect(await codeOf(sb.ports!.expose(80, { visibility: "public" }))).toBe(
      "Validation"
    );
    const res = await sb.ports!.fetch(8000, "/health?q=1");
    expect(await res.text()).toBe("proxied proxy/8000/health");
    const call = fake.requests.at(-1)!;
    expect(call.path).toBe(`/v1/runs/${sb.id}/proxy/8000/health`);
    expect(call.query.get("q")).toBe("1");
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("keeps proxied requests inside the sandbox's port, so the API key never reaches another route", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake);
    const a = await client.create();
    const b = await client.create();
    const crafted: [string, string][] = [
      ["dot-dot", "/../../exec"],
      ["dot-dot without a leading slash", "../../exec"],
      ["encoded dot-dot-slash", "/%2e%2e%2f%2e%2e%2fexec"],
      ["encoded slash", `/x%2F..%2F..%2F..%2F${b.id}`],
      ["mixed-case encoded dot", "/%2E%2e/%2e%2E/exec"],
      ["another sandbox's delete route", `/../../../${b.id}`],
      ["absolute URL", "https://evil.example/steal"],
      ["protocol-relative URL", "//evil.example/steal"],
      ["backslash", "/..\\..\\exec"],
      ["tab hidden inside dot-dot", "/.\t./.\t./exec"],
      ["fragment", "/ok#/../../exec"],
      ["malformed percent-encoding", "/%E0%A4%A"],
    ];
    for (const [name, path] of crafted) {
      const before = fake.requests.length;
      expect(
        await codeOf(a.ports!.fetch(8000, path, { method: "DELETE" })),
        name
      ).toBe("Validation");
      // Nothing was sent, so nothing carried the key anywhere.
      expect(fake.requests.length, name).toBe(before);
    }
    // b was never deleted through a's proxy.
    expect(fake.runs.get(b.id)?.run.status).toBe("running");

    for (const port of [0, -1, 65_536, 8000.5, Number.NaN]) {
      const before = fake.requests.length;
      expect(await codeOf(a.ports!.fetch(port, "/")), String(port)).toBe(
        "Validation"
      );
      expect(await codeOf(a.ports!.expose(port)), String(port)).toBe(
        "Validation"
      );
      expect(fake.requests.length, String(port)).toBe(before);
    }

    // A normal path (with encoded characters and a query) still works.
    const res = await a.ports!.fetch(8000, "/api/v1/items%20list?page=2");
    expect(res.ok).toBe(true);
    const call = fake.requests.at(-1)!;
    expect(call.path).toBe(`/v1/runs/${a.id}/proxy/8000/api/v1/items%20list`);
    expect(call.query.get("page")).toBe("2");
    expect(call.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("never follows a redirect from the sandbox with the account key", async () => {
    const fake = new FakeIsorun();
    const seen: { url: string; redirect?: RequestRedirect }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/proxy/")) {
        seen.push({ redirect: init?.redirect, url });
        // The app in the sandbox answers with a redirect to a sibling route.
        return new Response(null, {
          headers: { location: "/v1/runs/victim" },
          status: 307,
        });
      }
      return fake.fetch(input, init);
    };
    const sb = await createSandboxClient({
      provider: isorun({ apiKey: KEY, fetch }),
      telemetry: false,
    }).create();
    const res = await sb.ports!.fetch(8000, "/redir", { method: "DELETE" });
    expect(res.status).toBe(307);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe("manual");
    // Nothing reached the sibling route.
    expect(
      fake.requests.some((r) => r.path.startsWith("/v1/runs/victim"))
    ).toBe(false);
  });

  it("refuses a proxy URL for a crafted port or sandbox id at the client level", () => {
    const c = new IsorunClient({
      apiKey: KEY,
      apiUrl: API,
      fetch: () => Promise.reject(new Error("must not be called")),
    });
    const bad = (fn: () => unknown) => {
      try {
        fn();
        return "no error";
      } catch (e) {
        return e instanceof SandboxError ? e.code : String(e);
      }
    };
    expect(
      bad(() => c.proxyUrl("run_1", "8000/../../exec" as unknown as number))
    ).toBe("Validation");
    expect(bad(() => c.proxyUrl("..", 8000))).toBe("Validation");
    expect(bad(() => c.proxyUrl(".", 8000))).toBe("Validation");
    expect(bad(() => c.proxyUrl("", 8000))).toBe("Validation");
    // An id with a slash stays one encoded segment under /v1/runs.
    expect(c.proxyUrl("a/../../b", 8000, "/")).toBe(
      `${API}/v1/runs/a%2F..%2F..%2Fb/proxy/8000/`
    );
    expect(c.proxyUrl("run_1", 443)).toBe(`${API}/v1/runs/run_1/proxy/443/`);
  });

  it("reports a destroyed sandbox as gone and destroys twice quietly", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    await sb.destroy();
    await sb.destroy();
    expect(await codeOf(sb.getInfo())).toBe("NotFound");
  });

  it("lists sandboxes with state and limit filters, never by metadata", async () => {
    const fake = new FakeIsorun();
    const client = clientFor(fake);
    const a = await client.create();
    const b = await client.create();
    await b.pause();
    const all: string[] = [];
    for await (const info of client.list()) {
      all.push(`${info.id}:${info.state}`);
    }
    expect(all).toEqual([`${a.id}:running`, `${b.id}:paused`]);
    const paused: string[] = [];
    for await (const info of client.list({ state: "paused" })) {
      paused.push(info.id);
    }
    expect(paused).toEqual([b.id]);
    let n = 0;
    fake.flatList = true;
    for await (const _ of client.list({ limit: 1 })) {
      n++;
    }
    expect(n).toBe(1);
    const iter = client.list({ metadata: { team: "x" } });
    expect(
      await codeOf(
        (async () => {
          for await (const _ of iter) {
            /* drain */
          }
        })()
      )
    ).toBe("NotSupported");
    expect(await codeOf(client.getOrCreate({ name: "box" }))).toBe(
      "NotSupported"
    );
  });

  it("maps statuses", () => {
    expect(mapIsorunStatus("running")).toBe("running");
    expect(mapIsorunStatus("hibernated")).toBe("paused");
    expect(mapIsorunStatus("destroyed")).toBe("destroyed");
    expect(mapIsorunStatus(undefined)).toBe("unknown");
    expect(mapIsorunStatus("something-new")).toBe("unknown");
  });

  it("maps errors by HTTP status", () => {
    const e = (status: number, retryAfter?: number) =>
      mapIsorunError(
        new IsorunApiError(status, `HTTP ${status}`, "", retryAfter)
      );
    expect(e(401)?.code).toBe("Unauthorized");
    expect(e(403)?.code).toBe("Unauthorized");
    expect(e(404)?.code).toBe("NotFound");
    expect(e(409)?.code).toBe("Conflict");
    expect(e(400)?.code).toBe("Validation");
    expect(e(402)?.code).toBe("QuotaExceeded");
    expect(e(402)?.retryable).toBe(false);
    expect(e(429, 3)?.code).toBe("QuotaExceeded");
    expect(e(429, 3)?.retryable).toBe(true);
    expect(e(429, 3)?.retryAfterMs).toBe(3000);
    expect(e(504)?.code).toBe("Timeout");
    expect(e(503)?.code).toBe("Provider");
    expect(e(503)?.retryable).toBe(true);
    expect(e(302)).toBeUndefined();
    expect(mapIsorunError(new Error("x"))).toBeUndefined();
  });

  it("parses the error envelope from the wire", async () => {
    const fake = new FakeIsorun();
    const sb = await clientFor(fake).create();
    let caught: unknown;
    try {
      await clientFor(fake).connect("run_missing");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SandboxError);
    expect((caught as SandboxError).code).toBe("NotFound");
    expect((caught as SandboxError).message).toContain("not found");
    await sb.destroy();
  });

  it("checks image tags and writes quoted env files", () => {
    expect(() => assertPinnedImage("node:22-slim")).not.toThrow();
    expect(() => assertPinnedImage("python@sha256:abc")).not.toThrow();
    expect(() => assertPinnedImage("localhost:5000/team/agent")).not.toThrow();
    expect(() => assertPinnedImage("ghcr.io/org/agent:stable")).toThrow(
      /floating tag/
    );
    expect(() => assertPinnedImage("node:lts")).toThrow(/floating tag/);
    expect(envFileContent({ A: "x y", B: "$HOME" })).toBe(
      "export A='x y'\nexport B='$HOME'\n"
    );
  });
});
