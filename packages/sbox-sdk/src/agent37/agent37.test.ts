/**
 * Offline tests for the Agent37 adapter. Agent37 has no SDK, so `FakeAgent37`
 * is an in-memory Agent37 API served through an injected `fetch`: it routes the
 * same hosts, paths, methods, auth headers and JSON bodies as the documented
 * REST API (https://www.agent37.com/docs/agents-api/overview), and each
 * instance's exec runs on the in-memory provider's MiniShell so shell semantics
 * (exit codes, stderr, sleep/kill, files) are real.
 */
import { describe, expect, it } from "vitest";

import type {
  CallContext,
  DriverExec,
  DriverHandle,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import type { MemoryRaw } from "../memory/index.js";
import {
  AGENT37_CAPS,
  agent37,
  killByMarkerScript,
  mapAgent37Error,
  mapAgent37Status,
  pickShape,
  qualifyImage,
  toNetwork,
  toTemplateName,
} from "./index.js";
import type {
  Agent37Instance,
  Agent37Options,
  Agent37Template,
} from "./index.js";

const KEY = "sk_live_test";

interface Running {
  pid: number;
  command: string;
  exec: DriverExec;
}

interface FakeInstance {
  inst: Agent37Instance;
  box: DriverHandle<MemoryRaw>;
  procs: Map<number, Running>;
}

interface Recorded {
  host: string;
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: Headers;
}

const unq = (s: string) => s.replaceAll("'\\''", "'");

/**
 * MiniShell's `cd` does not carry into the next command of a list, so lift the
 * core's `sh -c 'cd <dir> && …'` wrapper (perCommandEnvCwd: false) into the
 * in-memory exec's native cwd. A real `sh` needs no help here.
 */
function splitCwd(script: string): { cwd?: string; rest: string } {
  const outer = /^sh -c '((?:[^']|'\\'')*)'$/s.exec(script);
  if (!outer) {
    return { rest: script };
  }
  const inner = unq(outer[1]!);
  const cd = /^cd '((?:[^']|'\\'')*)' && /.exec(inner);
  if (!cd) {
    return { rest: script };
  }
  return { cwd: unq(cd[1]!), rest: inner.slice(cd[0].length) };
}

const apiError = (status: number, code: string, message = code) =>
  Response.json({ error: { code, message } }, { status });
const flatError = (status: number, code: string) =>
  Response.json({ error: code }, { status });
const json = (obj: unknown, status = 200) => Response.json(obj, { status });

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) {
    s += String.fromCodePoint(b);
  }
  return btoa(s);
};

class FakeAgent37 {
  readonly mem = memory({ idPrefix: "a37" });
  readonly instances = new Map<string, FakeInstance>();
  readonly templates = new Map<string, Agent37Template>();
  readonly builds = new Map<
    string,
    {
      name: string;
      polls: number;
      status: string;
      context?: Uint8Array;
      description?: string;
    }
  >();
  readonly requests: Recorded[] = [];
  /** Answer the next fork with `202` + `provisioning`. */
  forkAccepted = false;
  /** Answer the next create with `202` + `provisioning`. */
  createAccepted = false;
  /** Provisioning instances end `failed` instead of `running`. */
  provisioningFails = false;
  #n = 0;
  #pid = 100;
  readonly ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };

  readonly fetch: typeof fetch = async (input, init) => {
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
      host: url.hostname,
      method,
      path: url.pathname,
      query: url.searchParams,
    });
    if (url.hostname === "uploads.test") {
      const id = url.pathname.slice(1);
      const b = this.builds.get(id)!;
      b.context = new Uint8Array(raw as Uint8Array);
      return new Response(null, { status: 200 });
    }
    if (url.hostname === "sandbox.agent37.app") {
      if (headers.get("x-agent37-key") !== KEY) {
        return flatError(401, "invalid_api_key");
      }
      const m = /^\/v1\/instances\/([^/]+)\/exec$/.exec(url.pathname);
      const fi = m ? this.instances.get(m[1]!) : undefined;
      if (!fi) {
        return flatError(404, "not_found");
      }
      if (fi.inst.status === "sleeping") {
        fi.inst.status = "running"; // exec wakes a sleeper
      }
      if (fi.inst.status !== "running") {
        return flatError(502, "container_unavailable");
      }
      return this.exec(fi, body, init?.signal ?? undefined);
    }
    if (url.hostname.endsWith(".agent37.app")) {
      return new Response(
        `preview ${url.hostname} ${url.pathname} key=${headers.get("x-agent37-key")}`
      );
    }
    if (headers.get("authorization") !== `Bearer ${KEY}`) {
      return apiError(401, "invalid_api_key");
    }
    return this.route(
      method,
      url.pathname.replace(/^\/v1/, ""),
      url.searchParams,
      body
    );
  };

  newInstance(body: any): Promise<FakeInstance> {
    return (async () => {
      const id = `i${String(++this.#n).padStart(9, "0")}`;
      const box = await this.mem.create({ env: body?.env }, this.ctx);
      const inst: Agent37Instance = {
        auto_delete_seconds: body?.auto_delete_seconds ?? null,
        auto_sleep: body?.auto_sleep ?? false,
        created: Math.floor(Date.now() / 1000),
        id,
        idle_timeout_seconds: body?.idle_timeout_seconds ?? 900,
        metadata: body?.metadata ?? null,
        name: body?.name ?? null,
        network: body?.network ?? "allow-all",
        public_ports: [],
        region: body?.region ?? "us",
        resources: body?.resources ?? { cpu: 2, disk: 4, memory: 4 },
        status: "running",
        template: body?.template ?? "agent37-base",
        type: body?.type ?? "default",
        url: `https://${id}.agent37.app`,
      };
      const fi = { box, inst, procs: new Map<number, Running>() };
      this.instances.set(id, fi);
      return fi;
    })();
  }

  async route(
    method: string,
    p: string,
    q: URLSearchParams,
    body: any
  ): Promise<Response> {
    let m: RegExpMatchArray | null;
    if (method === "GET" && p === "/billing") {
      return json({
        balance_usd: 10,
        instance_limit: 10,
        memory_limit_gb: 40,
        past_due: false,
        tier: 1,
      });
    }
    if (p === "/instances" && method === "POST") {
      if (body?.template && !this.isTemplate(body.template)) {
        return apiError(
          400,
          "invalid_request",
          `unknown template ${body.template}`
        );
      }
      const fi = await this.newInstance(body);
      if (this.createAccepted) {
        this.createAccepted = false;
        fi.inst.status = "provisioning";
        return json(fi.inst, 202);
      }
      return json(fi.inst, 201);
    }
    if (p === "/instances" && method === "GET") {
      return json({
        data: [...this.instances.values()].map((f) => f.inst).toReversed(),
      });
    }
    if ((m = p.match(/^\/instances\/([^/]+)(?:\/([a-z-]+))?(?:\/(\d+))?$/))) {
      const fi = this.instances.get(m[1]!);
      if (!fi || fi.inst.status === "deleted") {
        return apiError(404, "not_found");
      }
      return this.instanceRoute(fi, method, m[2] ?? "", m[3], q, body);
    }
    if (p === "/templates" && method === "GET") {
      return json({ data: [...this.templates.values()] });
    }
    if (p === "/templates" && method === "POST") {
      if (this.templates.has(body.name)) {
        return apiError(409, "template_conflict");
      }
      const t: Agent37Template = {
        created: 1,
        default_port: body.default_port ?? null,
        description: body.description ?? null,
        entrypoint: body.entrypoint ?? null,
        image_digest: "sha256:abc",
        image_ref: body.image_ref,
        name: body.name,
        revision: 1,
        scope: "workspace",
        status: "ready",
      };
      this.templates.set(t.name, t);
      return json(t, 201);
    }
    if ((m = p.match(/^\/templates\/([^/]+)$/))) {
      const name = decodeURIComponent(m[1]!).replace(/@.*$/, "");
      const t = this.templates.get(name);
      if (!t) {
        return apiError(404, "not_found");
      }
      if (method === "DELETE") {
        this.templates.delete(name);
        return json({ deleted: true, name });
      }
      if (method === "PATCH") {
        Object.assign(t, body, { revision: (t.revision ?? 0) + 1 });
      }
      return json(t);
    }
    if (p === "/template-builds" && method === "POST") {
      const id = `tb_${++this.#n}`;
      this.builds.set(id, {
        description: body.description,
        name: body.name,
        polls: 0,
        status: "created",
      });
      return json(
        {
          expires_at: 9e9,
          id,
          max_bytes: 1e9,
          name: body.name,
          status: "created",
          upload_url: `https://uploads.test/${id}`,
        },
        201
      );
    }
    if ((m = p.match(/^\/template-builds\/([^/]+)\/(start|logs)$/))) {
      const b = this.builds.get(m[1]!);
      if (!b) {
        return apiError(404, "not_found");
      }
      if (m[2] === "start") {
        if (!b.context) {
          return apiError(400, "invalid_request", "no context");
        }
        b.status = "building";
        return json({ id: m[1], status: "building" });
      }
      b.polls++;
      if (b.polls >= 2) {
        b.status = "succeeded";
        this.templates.set(b.name, {
          created: 2,
          description: b.description ?? null,
          image_digest: "sha256:built",
          name: b.name,
          revision: 1,
          scope: "workspace",
          status: "ready",
        });
      }
      const offset = Number(q.get("offset") ?? 0);
      const data = b.polls === 1 ? "#1 FROM debian\n#2 DONE\n" : "";
      return json({
        data,
        id: m[1],
        name: b.name,
        offset: offset + data.length,
        status: b.status,
        ...(b.status === "succeeded"
          ? {
              template: {
                image_digest: "sha256:built",
                name: b.name,
                revision: 1,
              },
            }
          : {}),
      });
    }
    return apiError(404, "not_found", `unexpected ${method} ${p}`);
  }

  isTemplate(name: string): boolean {
    return (
      name.startsWith("agent37-") ||
      this.templates.has(name.replace(/@.*$/, ""))
    );
  }

  async instanceRoute(
    fi: FakeInstance,
    method: string,
    action: string,
    sub: string | undefined,
    q: URLSearchParams,
    body: any
  ): Promise<Response> {
    const { inst } = fi;
    switch (`${method} ${action}`) {
      case "GET ": {
        if (inst.status === "provisioning") {
          if (this.provisioningFails) {
            inst.status = "failed";
            inst.status_reason = {
              code: "provisioning_failed",
              message: "boom",
            };
            return json(inst);
          }
          inst.status = "running"; // the platform finishes the 202 fork
          return json({ ...inst, status: "provisioning" });
        }
        return json(inst);
      }
      case "PATCH ": {
        for (const k of [
          "name",
          "metadata",
          "network",
          "auto_sleep",
          "idle_timeout_seconds",
          "auto_delete_seconds",
        ] as const) {
          if (k in body) {
            (inst as any)[k] = body[k];
          }
        }
        return json(inst);
      }
      case "DELETE ": {
        await fi.box.destroy(this.ctx);
        inst.status = "deleted";
        return json({ deleted: true, id: inst.id });
      }
      case "POST stop": {
        inst.status = "stopped";
        return json({ id: inst.id, status: "stopped" });
      }
      case "POST sleep": {
        if (inst.status !== "running" && inst.status !== "sleeping") {
          return apiError(400, "invalid_request");
        }
        inst.status = "sleeping";
        return json({ id: inst.id, status: "sleeping" });
      }
      case "POST start": {
        inst.status = "running";
        return json({ id: inst.id, status: "running" });
      }
      case "POST fork": {
        const [child] = await fi.box.fork!(1, this.ctx);
        const next = await this.newInstance({
          ...inst,
          ...body,
          template: inst.template,
        });
        next.box = child!;
        if (this.forkAccepted) {
          this.forkAccepted = false;
          next.inst.status = "provisioning";
          return json(next.inst, 202);
        }
        return json(next.inst, 201);
      }
      case "POST snapshot": {
        const prev = this.templates.get(body.name);
        const t: Agent37Template = {
          agents: [],
          created: 1_764_662_400,
          description: body.description ?? null,
          image_digest: "sha256:snap",
          name: body.name,
          revision: (prev?.revision ?? 0) + 1,
          scope: "workspace",
          status: "saving",
        };
        this.templates.set(t.name, t);
        return json(t, 201);
      }
      case "POST signed-url": {
        return json({
          domain_urls: [],
          expires_at: 1_717_999_200,
          port: body.port,
          url: `https://${inst.id}-${body.port}.agent37.app/?a37_token=tok`,
        });
      }
      case "POST public-ports": {
        if (inst.public_ports!.some((pp) => pp.port === body.port)) {
          return apiError(409, "public_port_exists");
        }
        const pp = {
          created: 1,
          domain_urls: [],
          label: null,
          port: body.port,
          prefix: null,
          url: `https://slug${body.port}x.agent37.app`,
        };
        inst.public_ports!.push(pp);
        return json(pp, 201);
      }
      case "DELETE public-ports": {
        const port = Number(sub);
        if (!inst.public_ports!.some((pp) => pp.port === port)) {
          return apiError(404, "not_found");
        }
        inst.public_ports = inst.public_ports!.filter((pp) => pp.port !== port);
        return json({ deleted: true, port });
      }
      case "GET metrics": {
        return json({
          fetched_at: 1_783_293_600,
          hours: Number(q.get("hours")),
          limits: {
            cpu_cores: 2,
            disk_bytes: 6_442_450_944,
            memory_bytes: 4_294_967_296,
          },
          series: {
            cpu_cores: [
              [1_783_290_000, 0.12],
              [1_783_290_360, 0.5],
            ],
            disk_bytes: [[1_783_290_360, 2_147_483_648]],
            memory_bytes: [[1_783_290_360, 1_073_741_824]],
          },
          step_seconds: 60,
        });
      }
      default: {
        return apiError(404, "not_found", `unexpected ${method} ${action}`);
      }
    }
  }

  async exec(
    fi: FakeInstance,
    body: { command: string; user?: string; background?: boolean },
    signal?: AbortSignal
  ): Promise<Response> {
    if (body.user !== undefined && body.user !== "root") {
      return apiError(400, "invalid_request", "user");
    }
    const cmd = body.command;
    const res = (r: { exit_code: number; stdout?: string; stderr?: string }) =>
      json({ stderr: "", stdout: "", truncated: false, ...r });
    let m: RegExpExecArray | null;
    // The adapter's /proc kill scripts: MiniShell has no functions or `for`.
    if ((m = /^m=(sbox-); m="\$\{m\}([0-9a-f]+)"/.exec(cmd))) {
      const marker = m[1]! + m[2]!;
      for (const r of fi.procs.values()) {
        if (r.command.includes(marker)) {
          await r.exec.kill("SIGKILL");
        }
      }
      return res({ exit_code: 0 });
    }
    if ((m = /^k\(\)\{.*?\}; k (\d+); kill -(\d+) -- -\d+/.exec(cmd))) {
      await fi.procs.get(Number(m[1]))?.exec.kill(`SIG${m[2]}`);
      return res({ exit_code: 0 });
    }
    // The adapter's chunked reads: MiniShell has no `wc`/`dd`.
    if ((m = /^p='((?:[^']|'\\'')*)'; if \[ -d "\$p" \]/.exec(cmd))) {
      const path = unq(m[1]!);
      const st = await Promise.resolve()
        .then(() => fi.box.stat!(path, this.ctx))
        .catch(() => undefined);
      if (st?.type === "dir") {
        return res({ exit_code: 21, stderr: `${path}: Is a directory\n` });
      }
      if (!st) {
        return res({
          exit_code: 44,
          stderr: `${path}: No such file or directory\n`,
        });
      }
      const data = await fi.box.readFile(path, this.ctx);
      const bs = Number(/bs=(\d+)/.exec(cmd)![1]);
      return res({
        exit_code: 0,
        stdout: `${data.length}\n${b64(data.subarray(0, bs))}\n`,
      });
    }
    if (
      (m =
        /^dd if='((?:[^']|'\\'')*)' bs=(\d+) skip=(\d+) count=1 2>\/dev\/null \| base64$/.exec(
          cmd
        ))
    ) {
      const data = await fi.box.readFile(unq(m[1]!), this.ctx);
      const bs = Number(m[2]);
      const i = Number(m[3]);
      return res({
        exit_code: 0,
        stdout: `${b64(data.subarray(i * bs, (i + 1) * bs))}\n`,
      });
    }
    const pid = ++this.#pid;
    if (body.background) {
      const bg =
        /^sh -c '((?:[^']|'\\'')*)' (sbox-[0-9a-f]+) >(\S+) 2>(\S+); echo \$\? >(\S+)$/s.exec(
          cmd
        );
      if (!bg) {
        return apiError(
          400,
          "invalid_request",
          `unexpected background command ${cmd}`
        );
      }
      const { cwd, rest } = splitCwd(unq(bg[1]!));
      const ex = fi.box.exec(rest, { cwd }, this.ctx);
      fi.procs.set(pid, { command: cmd, exec: ex, pid });
      void (async () => {
        let out = "";
        let err = "";
        let code = 0;
        for await (const ev of ex) {
          if (ev.type === "stdout") {
            out += ev.data;
          } else if (ev.type === "stderr") {
            err += ev.data;
          } else {
            code = ev.exitCode;
          }
        }
        fi.procs.delete(pid);
        const enc = new TextEncoder();
        await fi.box.writeFile(bg[3]!, enc.encode(out), this.ctx);
        await fi.box.writeFile(bg[4]!, enc.encode(err), this.ctx);
        if (code < 128) {
          // A signal kills the whole group, wrapper included: no rc file.
          await fi.box.writeFile(bg[5]!, enc.encode(`${code}\n`), this.ctx);
        }
      })();
      return json({ pid });
    }
    const wrapped = /^sh -c '((?:[^']|'\\'')*)' (sbox-[0-9a-f]+)$/s.exec(cmd);
    const script = wrapped ? unq(wrapped[1]!) : cmd;
    const { cwd, rest } = splitCwd(script);
    const ex = fi.box.exec(rest, { cwd }, this.ctx);
    fi.procs.set(pid, { command: cmd, exec: ex, pid });
    signal?.addEventListener("abort", () => void ex.kill(), { once: true });
    let stdout = "";
    let stderr = "";
    let code = 0;
    for await (const ev of ex) {
      if (ev.type === "stdout") {
        stdout += ev.data;
      } else if (ev.type === "stderr") {
        stderr += ev.data;
      } else {
        code = ev.exitCode;
      }
    }
    fi.procs.delete(pid);
    if (signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    return res({ exit_code: code, stderr, stdout });
  }
}

const make = (fake: FakeAgent37, extra: Agent37Options = {}) =>
  agent37({ apiKey: KEY, fetch: fake.fetch, pollIntervalMs: 5, ...extra });

const clientFor = (fake: FakeAgent37, extra: Agent37Options = {}) =>
  createSandboxClient({ provider: make(fake, extra), telemetry: false });

/** Create bodies, minus the per-call idempotency marker the core always sends. */
const createBodies = (fake: FakeAgent37) =>
  fake.requests
    .filter((r) => r.method === "POST" && r.path === "/v1/instances")
    .map((r) => {
      const { metadata, ...rest } = r.body;
      const { "sbox-idem": _idem, ...meta } = metadata ?? {};
      return Object.keys(meta).length > 0 ? { ...rest, metadata: meta } : rest;
    });

describe("agent37 adapter (offline)", () => {
  it("declares truthful capabilities and flags", () => {
    const p = agent37({ apiKey: KEY });
    expect(p.name).toBe("agent37");
    expect(p.capabilities).toBe(AGENT37_CAPS);
    expect(p.capabilities.streaming).toBe("unsupported");
    expect(p.capabilities.filesUpload).toBe("emulated");
    expect(p.capabilities.volumes).toBe("unsupported");
    expect(p.flags.perCommandEnvCwd).toBe(false);
    expect(p.flags.preservesMemoryOnPause).toBe(true);
    expect(p.flags.previewBrowserAuth).toBe(true);
    expect(p.flags.templateSources).toEqual(["dockerfile", "image"]);
    expect(p.templates).toBeDefined();
  });

  it("passes the offline conformance suite through the fake API", async () => {
    const fake = new FakeAgent37();
    const report = await runConformance(make(fake), { live: true });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.checks.length).toBe(37);
  }, 60_000);

  it("maps a rich spec onto the create request", async () => {
    const fake = new FakeAgent37();
    const client = clientFor(fake, { instanceType: "vm" });
    await client.create({
      env: { A: "1" },
      idempotencyKey: "idem-1",
      lifecycle: { idleTimeoutMs: 600_000, onIdle: "destroy" },
      metadata: { team: "x" },
      name: "box",
      network: {
        domains: ["github.com"],
        cidrs: ["203.0.113.0/24"],
        mode: "allow-list",
      },
      ports: [3000],
      previewVisibility: "public",
      region: "eu",
      resources: { diskMB: 10_000, memoryMB: 6000, vcpus: 2 },
      secrets: [{ name: "TOKEN", value: "s3cret" }],
      template: "agent37-ubuntu",
    });
    expect(createBodies(fake)[0]).toEqual({
      auto_delete_seconds: 3600,
      auto_sleep: true,
      env: { A: "1", TOKEN: "s3cret" },
      idle_timeout_seconds: 600,
      metadata: { team: "x" },
      name: "box",
      network: { allow: ["github.com", "203.0.113.0/24"] },
      public_ports: [{ port: 3000 }],
      region: "eu",
      resources: { cpu: 4, disk: 10, memory: 8 },
      template: "agent37-ubuntu",
      type: "vm",
    });
    const raw = fake.requests.find(
      (r) => r.path === "/v1/instances" && r.method === "POST"
    )!;
    expect(raw.body.metadata).toEqual({ "sbox-idem": "idem-1", team: "x" });
  });

  it("sends an empty body for the defaults and boots snapshots as templates", async () => {
    const fake = new FakeAgent37();
    fake.templates.set("my-setup", { name: "my-setup", scope: "workspace" });
    const client = clientFor(fake);
    await client.create();
    await client.create({ fromSnapshot: "my-setup@2" });
    expect(createBodies(fake)).toEqual([{}, { template: "my-setup@2" }]);
  });

  it("picks the smallest documented shape", () => {
    expect(pickShape(undefined, undefined)).toBeUndefined();
    expect(pickShape({ vcpus: 1 }, undefined)).toEqual({ cpu: 2, memory: 4 });
    expect(pickShape({ memoryMB: 16_384 }, undefined)).toEqual({
      cpu: 4,
      memory: 16,
    });
    expect(pickShape({ diskMB: 500 }, undefined)).toEqual({
      cpu: 2,
      disk: 2,
      memory: 4,
    });
    expect(pickShape({ vcpus: 8 }, "performance")).toEqual({
      cpu: 8,
      memory: 64,
    });
    expect(() => pickShape({ vcpus: 8 }, "default")).toThrow(/8\/64 needs/);
  });

  it("rejects what Agent37 cannot honor before any request", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    for (const spec of [
      { resources: { gpu: "A100" } },
      { volumes: [{ id: "v", mountPath: "/data" }] },
      { lifecycle: { maxAgeMs: 60_000 } },
      { secrets: [{ name: "VAULTED" }] },
      { secrets: [{ mode: "egress" as const, name: "X", value: "y" }] },
      {
        network: {
          deny: { domains: ["evil.com"] },
          mode: "allow-all" as const,
        },
      },
    ]) {
      await expect(p.create(spec, fake.ctx)).rejects.toMatchObject({
        code: "Validation",
      });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("is idempotent on retried creates with the same key", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    const ctx = { attempt: 1, fetch: fake.fetch, idempotencyKey: "k1" };
    const a = await p.create({}, ctx);
    const b = await p.create({}, { ...ctx, attempt: 2 });
    expect(b.id).toBe(a.id);
    expect(fake.instances.size).toBe(1);
    // The idempotency marker never leaks into user metadata.
    expect((await a.getInfo(ctx)).metadata).toEqual({});
  });

  it("deletes an instance that fails to come up instead of orphaning it", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    fake.createAccepted = true;
    fake.provisioningFails = true;
    await expect(p.create({}, fake.ctx)).rejects.toMatchObject({
      code: "Provider",
    });
    const [only] = [...fake.instances.values()];
    expect(only!.inst.status).toBe("deleted");
    expect(
      fake.requests.filter((r) => r.method === "DELETE").map((r) => r.path)
    ).toEqual([`/v1/instances/${only!.inst.id}`]);
  });

  it("clears a failed earlier attempt before a retried create", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    const failed = await fake.newInstance({ metadata: { "sbox-idem": "k9" } });
    failed.inst.status = "failed";
    const ctx = { attempt: 2, fetch: fake.fetch, idempotencyKey: "k9" };
    const sb = await p.create({}, ctx);
    expect(sb.id).not.toBe(failed.inst.id);
    expect(failed.inst.status).toBe("deleted");
    expect(fake.instances.get(sb.id)!.inst.status).toBe("running");
  });

  it("deletes a fork that fails to come up", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    fake.forkAccepted = true;
    fake.provisioningFails = true;
    await expect(sb.fork()).rejects.toMatchObject({ code: "Provider" });
    const child = [...fake.instances.values()].find((f) => f.inst.id !== sb.id);
    expect(child!.inst.status).toBe("deleted");
    expect(fake.instances.get(sb.id)!.inst.status).toBe("running");
  });

  it("rounds idle timeouts up to whole seconds within 300-86400 s", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    for (const idleTimeoutMs of [300_001, 1000, 90_000_000]) {
      await p.create({ lifecycle: { idleTimeoutMs } }, fake.ctx);
    }
    expect(createBodies(fake).map((b) => b.idle_timeout_seconds)).toEqual([
      301, 300, 86_400,
    ]);
  });

  it("lists every instance and filters metadata, state and limit client-side", async () => {
    const fake = new FakeAgent37();
    const client = clientFor(fake);
    const boxes = [];
    for (let i = 0; i < 5; i++) {
      boxes.push(await client.create({ metadata: { i: String(i % 2) } }));
    }
    await boxes[0]!.destroy();
    await boxes[1]!.pause();
    const all = [];
    for await (const s of client.list()) {
      all.push(s.id);
    }
    expect(all).toHaveLength(4); // the deleted one is gone
    const odd = [];
    for await (const s of client.list({ metadata: { i: "1" } })) {
      odd.push(s.metadata.i);
    }
    expect(odd).toEqual(["1", "1"]);
    const paused = [];
    for await (const s of client.list({ state: "paused" })) {
      paused.push(s.id);
    }
    expect(paused).toEqual([boxes[1]!.id]);
    const limited = [];
    for await (const s of client.list({ limit: 3 })) {
      limited.push(s);
    }
    expect(limited).toHaveLength(3);
  });

  it("maps pause/resume/stop onto sleep/start/stop and reports live state", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    await sb.pause();
    expect((await sb.getInfo()).state).toBe("paused");
    await sb.resume();
    expect((await sb.getInfo()).state).toBe("running");
    await sb.stop();
    expect((await sb.getInfo()).state).toBe("stopped");
    const actions = fake.requests
      .filter(
        (r) => r.method === "POST" && /\/(sleep|start|stop)$/.test(r.path)
      )
      .map((r) => r.path.split("/").at(-1));
    expect(actions).toEqual(["sleep", "start", "stop"]);
    await sb.destroy();
    await sb.destroy(); // a repeat delete (404) is not an error
  });

  it("runs exec on sandbox.agent37.app with X-Agent37-Key and a kill marker", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    await sb.commands.run("echo hi", { user: "root" });
    const req = fake.requests.findLast((r) => r.path.endsWith("/exec"))!;
    expect(req.host).toBe("sandbox.agent37.app");
    expect(req.headers.get("x-agent37-key")).toBe(KEY);
    expect(req.headers.get("authorization")).toBeNull();
    expect(req.body.user).toBe("root");
    expect(req.body.command).toMatch(/^sh -c 'echo hi' sbox-[0-9a-f]{12}$/);
    await expect(
      sb.commands.run("true", { user: "node" })
    ).rejects.toMatchObject({
      code: "Validation",
    });
  });

  it("never matches its own kill script", () => {
    const script = killByMarkerScript("sbox-0123456789ab");
    expect(script).not.toContain("sbox-0123456789ab");
    expect(script).toContain(`m=sbox-; m="${"$"}{m}0123456789ab"`);
  });

  it("maps flat transport errors from the exec host", async () => {
    const fake = new FakeAgent37();
    const p = make(fake);
    const h = await p.create({}, fake.ctx);
    fake.instances.get(h.id)!.inst.status = "stopped";
    const events = h.exec("echo x", {}, fake.ctx);
    await expect(
      (async () => {
        for await (const _ of events) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "Provider", status: 502 });
  });

  it("writes files in chunks small enough for one argv string", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    const big = new Uint8Array(300 * 1024);
    for (let i = 0; i < big.length; i++) {
      big[i] = (i * 7) % 256;
    }
    await sb.files.write("/tmp/deep/big.bin", big);
    const writes = fake.requests.filter(
      (r) => r.path.endsWith("/exec") && /base64 -d/.test(r.body.command)
    );
    expect(writes).toHaveLength(4); // 90 KiB chunks
    for (const w of writes) {
      expect(w.body.command.length).toBeLessThan(128 * 1024);
    }
    const got = await (await sb.files.read("/tmp/deep/big.bin")).bytes();
    expect(got.length).toBe(big.length);
    expect(got.every((b, i) => b === (i * 7) % 256)).toBe(true);
    const reads = fake.requests.filter(
      (r) => r.path.endsWith("/exec") && /^(p=|dd )/.test(r.body.command)
    );
    expect(reads).toHaveLength(2); // 256 KiB chunks
    await expect(sb.files.read("/tmp")).rejects.toMatchObject({
      code: "Validation",
    });
  });

  it("spawns background processes and kills them by pid", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    const p = await sb.commands.spawn("echo bg; echo oops >&2; exit 4");
    expect(p.id).toMatch(/^\d+$/);
    const bgReq = fake.requests.find((r) => r.body?.background === true)!;
    expect(bgReq.body.command).toMatch(/>\/tmp\/\.sbox-[0-9a-f]+\.out 2>/);
    await expect(p.wait()).resolves.toMatchObject({
      exitCode: 4,
      stderr: "oops\n",
      stdout: "bg\n",
    });
    const slow = await sb.commands.spawn("sleep 30");
    await sb.commands.kill(slow.id, "TERM");
    await expect(slow.wait()).resolves.toMatchObject({ exitCode: 143 });
    await expect(sb.commands.kill("not-a-pid")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("previews: signed URLs for private, public ports for public", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake, { signedUrlTtlSeconds: 120 }).create();
    const priv = await sb.ports!.expose(9119, { visibility: "private" });
    expect(priv).toMatchObject({
      auth: { type: "signed-url" },
      port: 9119,
      url: `https://${sb.id}-9119.agent37.app/?a37_token=tok`,
      wsUrl: `wss://${sb.id}-9119.agent37.app/?a37_token=tok`,
    });
    expect(priv.expiresAt).toEqual(new Date(1_717_999_200_000));
    const signReq = fake.requests.find((r) => r.path.endsWith("/signed-url"))!;
    expect(signReq.body).toEqual({ port: 9119, ttl_seconds: 120 });

    const pub = await sb.ports!.expose(8080);
    expect(pub).toMatchObject({
      auth: { type: "public" },
      url: "https://slug8080x.agent37.app",
    });
    const again = await sb.ports!.expose(8080); // reused, not a 409
    expect(again.url).toBe(pub.url);
    expect((await sb.ports!.list()).map((x) => x.port)).toEqual([8080]);
    await sb.ports!.unexpose(8080);
    await sb.ports!.unexpose(8080); // already gone: no error
    expect(await sb.ports!.list()).toEqual([]);

    const res = await sb.ports!.fetch(3000, "/hi");
    expect(await res.text()).toBe(
      `preview ${sb.id}-3000.agent37.app /hi key=${KEY}`
    );
  });

  it("sets egress policies through PATCH network", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    await sb.network!.setEgressPolicy({ mode: "block-all" });
    expect(fake.instances.get(sb.id)!.inst.network).toBe("deny-all");
    await sb.network!.setEgressPolicy({
      domains: ["*.npmjs.org"],
      mode: "allow-list",
    });
    expect(fake.instances.get(sb.id)!.inst.network).toEqual({
      allow: ["*.npmjs.org"],
    });
    expect(toNetwork({ mode: "allow-list" })).toBe("deny-all");
    expect(() =>
      toNetwork({
        inject: [{ domains: ["x"], headers: {} }],
        mode: "allow-all",
      })
    ).toThrow(/injection/);
  });

  it("snapshots to a template and forks without the internal metadata", async () => {
    const fake = new FakeAgent37();
    const client = clientFor(fake);
    const sb = await client.getOrCreate({ name: "named" });
    const snap = await sb.snapshots!.create({ name: "My Setup" });
    expect(snap).toMatchObject({
      id: "my-setup@1",
      includesMemory: false,
      name: "my-setup",
      provider: "agent37",
    });
    await expect(
      sb.snapshots!.create({ mode: "memory" })
    ).rejects.toMatchObject({ code: "NotSupported" });
    const booted = await client.create({ fromSnapshot: snap });
    expect(createBodies(fake).at(-1)).toEqual({ template: "my-setup@1" });
    await booted.destroy();
    await sb.snapshots!.delete(snap);
    expect(fake.templates.has("my-setup")).toBe(false);

    fake.forkAccepted = true; // 202 provisioning -> poll until running
    const [child] = await sb.fork();
    expect(child!.id).not.toBe(sb.id);
    expect((await child!.getInfo()).state).toBe("running");
    const forkReq = fake.requests.find((r) => r.path.endsWith("/fork"))!;
    expect(forkReq.body.metadata).toEqual({});
  });

  it("reads the latest metrics sample", async () => {
    const fake = new FakeAgent37();
    const sb = await clientFor(fake).create();
    const m = await sb.metrics();
    expect(m).toMatchObject({
      cpuPercent: 25,
      diskTotalMB: 6144,
      diskUsedMB: 2048,
      memoryTotalMB: 4096,
      memoryUsedMB: 1024,
    });
    expect(m.timestamp).toEqual(new Date(1_783_290_360_000));
  });

  it("registers image templates with a keep-alive command and reuses them by cache key", async () => {
    const fake = new FakeAgent37();
    const client = clientFor(fake);
    const events: string[] = [];
    const ref = await client.templates!.build(
      { name: "Node App", source: { image: "node:22" } },
      { onEvent: (e) => events.push(e.type === "status" ? e.status : "log") }
    );
    expect(ref.id).toBe("node-app");
    const t = fake.templates.get("node-app")!;
    expect(t.image_ref).toBe("docker.io/library/node:22");
    expect(t.entrypoint).toEqual([
      "/bin/sh",
      "-c",
      "while :; do sleep 3600; done",
    ]);
    expect(t.description).toMatch(/^sbox-cache:[0-9a-f]+$/);
    expect(events).toContain("ready");
    const fresh = clientFor(fake); // new process: no in-memory memo
    const again: string[] = [];
    const ref2 = await fresh.templates!.build(
      { name: "Node App", source: { image: "node:22" } },
      { onEvent: (e) => again.push(e.type === "status" ? e.status : "log") }
    );
    expect(ref2.id).toBe(ref.id);
    expect(again).toEqual(["cached"]);
    const sb = await client.create({ template: ref });
    expect(createBodies(fake).at(-1)).toEqual({ template: "node-app" });
    await sb.destroy();
  });

  it("builds Dockerfiles in the cloud from a gzipped context", async () => {
    const fake = new FakeAgent37();
    const client = clientFor(fake);
    const logs: string[] = [];
    const ref = await client.templates!.build(
      {
        env: { MODE: "prod" },
        source: {
          context: { "app.txt": "hello" },
          dockerfile: "FROM debian:12\nCOPY app.txt /app/",
        },
        workdir: "/app",
      },
      { onEvent: (e) => e.type === "log" && logs.push(e.line) }
    );
    expect(ref.id).toMatch(/^sbox-[0-9a-f]{16}$/);
    expect(logs).toEqual(["#1 FROM debian", "#2 DONE"]);
    const build = [...fake.builds.values()][0]!;
    const tar = new Uint8Array(
      await new Response(
        new Blob([build.context! as BlobPart])
          .stream()
          .pipeThrough(new DecompressionStream("gzip"))
      ).arrayBuffer()
    );
    const text = new TextDecoder().decode(tar);
    expect(text).toContain("app.txt");
    expect(text).toContain(
      'FROM debian:12\nCOPY app.txt /app/\nENV MODE="prod"\nWORKDIR /app'
    );
    const upload = fake.requests.find((r) => r.host === "uploads.test")!;
    expect(upload.headers.get("authorization")).toBeNull();
    expect(upload.headers.get("x-agent37-key")).toBeNull();
    expect((await client.templates!.get(ref.id))?.id).toBe(ref.id);
    const listed = [];
    for await (const t of client.templates!.list()) {
      listed.push(t.id);
    }
    expect(listed).toEqual([ref.id]);
    await client.templates!.delete(ref);
    expect(fake.templates.size).toBe(0);
  });

  it("verifies with GET /v1/billing and never creates", async () => {
    const fake = new FakeAgent37();
    const ok = await clientFor(fake).verify();
    expect(ok).toEqual({ ok: true, provider: "agent37" });
    const bad = await createSandboxClient({
      provider: agent37({ apiKey: "nope", fetch: fake.fetch }),
      telemetry: false,
    }).verify();
    expect(!bad.ok && bad.error.code).toBe("Unauthorized");
    expect(fake.requests.map((r) => r.path)).toEqual([
      "/v1/billing",
      "/v1/billing",
    ]);
    expect(fake.instances.size).toBe(0);
  });

  it("reads the key from AGENT37_API_KEY and fails fast without one", async () => {
    const fake = new FakeAgent37();
    const prev = process.env.AGENT37_API_KEY;
    try {
      delete process.env.AGENT37_API_KEY;
      const none = await createSandboxClient({
        provider: agent37({ fetch: fake.fetch }),
        telemetry: false,
      }).verify();
      expect(!none.ok && none.error.code).toBe("Unauthorized");
      expect(fake.requests).toHaveLength(0);
      process.env.AGENT37_API_KEY = KEY;
      const ok = await createSandboxClient({
        provider: agent37({ fetch: fake.fetch }),
        telemetry: false,
      }).verify();
      expect(ok.ok).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env.AGENT37_API_KEY;
      } else {
        process.env.AGENT37_API_KEY = prev;
      }
    }
  });

  it("maps every instance status", () => {
    expect(mapAgent37Status("provisioning")).toBe("creating");
    expect(mapAgent37Status("starting")).toBe("creating");
    expect(mapAgent37Status("waking")).toBe("creating");
    expect(mapAgent37Status("restarting")).toBe("creating");
    expect(mapAgent37Status("updating")).toBe("creating");
    expect(mapAgent37Status("running")).toBe("running");
    expect(mapAgent37Status("sleeping")).toBe("paused");
    expect(mapAgent37Status("stopping")).toBe("stopped");
    expect(mapAgent37Status("stopped")).toBe("stopped");
    expect(mapAgent37Status("failed")).toBe("error");
    expect(mapAgent37Status("deleting")).toBe("destroyed");
    expect(mapAgent37Status("deleted")).toBe("destroyed");
    expect(mapAgent37Status("bogus")).toBe("unknown");
  });

  it("maps both error envelopes and HTTP statuses", async () => {
    const errOf = async (res: Response) => {
      const p = agent37({ apiKey: KEY, fetch: async () => res.clone() });
      try {
        await p.connect("x", { attempt: 1, fetch: globalThis.fetch });
      } catch (error) {
        return mapAgent37Error(error);
      }
      return undefined;
    };
    expect((await errOf(apiError(401, "invalid_api_key")))?.code).toBe(
      "Unauthorized"
    );
    expect((await errOf(apiError(403, "ip_not_allowed")))?.code).toBe(
      "Unauthorized"
    );
    expect((await errOf(apiError(404, "not_found")))?.code).toBe("NotFound");
    expect((await errOf(flatError(404, "not_found")))?.code).toBe("NotFound");
    expect((await errOf(apiError(400, "invalid_request")))?.code).toBe(
      "Validation"
    );
    expect((await errOf(apiError(409, "invalid_request")))?.code).toBe(
      "Conflict"
    );
    expect((await errOf(apiError(409, "template_conflict")))?.code).toBe(
      "Conflict"
    );
    expect(await errOf(apiError(402, "insufficient_balance"))).toMatchObject({
      code: "QuotaExceeded",
      retryable: false,
    });
    expect(await errOf(apiError(409, "instance_limit_reached"))).toMatchObject({
      code: "QuotaExceeded",
      retryable: false,
    });
    expect(await errOf(apiError(429, "rate_limited"))).toMatchObject({
      code: "QuotaExceeded",
      retryable: true,
    });
    expect(await errOf(apiError(503, "no_capacity"))).toMatchObject({
      code: "QuotaExceeded",
      retryable: true,
    });
    expect(await errOf(apiError(409, "try_again"))).toMatchObject({
      code: "Conflict",
      retryable: true,
    });
    expect((await errOf(flatError(504, "try_again")))?.code).toBe("Timeout");
    expect((await errOf(flatError(503, "wake_timeout")))?.code).toBe("Timeout");
    expect(await errOf(apiError(502, "provisioning_failed"))).toMatchObject({
      code: "Provider",
      retryable: true,
    });
    expect((await errOf(new Response("boom", { status: 418 })))?.code).toBe(
      "Provider"
    );
    expect((await errOf(new Response("", { status: 429 })))?.code).toBe(
      "QuotaExceeded"
    );
    expect(mapAgent37Error(new DOMException("x", "AbortError"))?.code).toBe(
      "Timeout"
    );
    const headersTimeout = new TypeError("fetch failed", {
      cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
    });
    expect(mapAgent37Error(headersTimeout)?.code).toBe("Timeout");
  });

  it("normalizes template names and image references", () => {
    expect(toTemplateName("My Setup!")).toBe("my-setup");
    expect(toTemplateName("1st")).toBe("t-1st");
    expect(toTemplateName("agent37-mine")).toBe("sbox-agent37-mine");
    expect(toTemplateName("x".repeat(80))).toHaveLength(63);
    expect(qualifyImage("debian:12")).toBe("docker.io/library/debian:12");
    expect(qualifyImage("acme/app:1")).toBe("docker.io/acme/app:1");
    expect(qualifyImage("ghcr.io/acme/app:1")).toBe("ghcr.io/acme/app:1");
  });
});
