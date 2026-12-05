/**
 * Offline tests for the Styne adapter. `FakeStyne` is an in-memory copy of the
 * sandbox REST API (https://docs.styne.ai/api-reference) served through an
 * injected `fetch`: the same paths, methods, bearer auth, JSON bodies, NDJSON
 * command streams and error envelopes. Each sandbox runs on the in-memory
 * provider's MiniShell, so exit codes, stderr, kills and files are real.
 */
import { describe, expect, it } from "vitest";

import type {
  CallContext,
  DriverHandle,
  DriverProcess,
  OutputEvent,
  SnapshotRef,
} from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import type { MemoryRaw } from "../memory/index.js";
import {
  decodeTemplate,
  encodeTemplate,
  IDEM_KEY,
  mapStyneError,
  mapStyneState,
  pickSize,
  STYNE_CAPS,
  StyneApiError,
  styne,
  toCreateNetwork,
  toNetworkRules,
  toSignal,
} from "./index.js";
import type { StyneOptions, StyneSandbox, StyneVolume } from "./index.js";

const KEY = "sk_styne_test";
const API = "https://api.styne.ai";
const DOMAIN = "styne.app";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  headers: Headers;
}

interface Cmd {
  frames: Record<string, unknown>[];
  done: boolean;
  proc: {
    kill(signal?: string): Promise<void>;
    writeStdin?(d: Uint8Array): Promise<void>;
    closeStdin?(): Promise<void>;
  };
  wake: () => void;
  changed: Promise<void>;
}

interface FakeBox {
  sb: StyneSandbox & { trafficAccessToken: string };
  box: DriverHandle<MemoryRaw>;
  killed: boolean;
  ports: Map<number, boolean>;
}

const err = (
  status: number,
  code: string,
  message = code,
  headers?: HeadersInit
) =>
  Response.json(
    {
      code: status,
      error_code: code,
      evidence: {},
      message,
      origin: "styne",
      request_id: "req_1",
    },
    { headers, status }
  );
const json = (obj: unknown, status = 200) => Response.json(obj, { status });
const none = () => new Response(null, { status: 204 });

const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) {
    s += String.fromCodePoint(b);
  }
  return btoa(s);
};
const enc = new TextEncoder();

class FakeStyne {
  readonly mem = memory({ idPrefix: "sty" });
  readonly boxes = new Map<string, FakeBox>();
  readonly cmds = new Map<string, Map<number, Cmd>>();
  /** snapshot name -> memory snapshot ref */
  readonly snapshots = new Map<
    string,
    { ref: SnapshotRef; sandboxID: string }
  >();
  readonly volumes = new Map<string, StyneVolume>();
  readonly requests: Recorded[] = [];
  readonly ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
  /** Answer the next N creates with `202 image_building`. */
  imageBuilding = 0;
  /**
   * Answer the next N creates with `409 conflict`, as for an Idempotency-Key
   * whose first request is still running; the first one also makes the
   * sandbox that request is creating.
   */
  keyInFlight = 0;
  /** Make the fork answer an error entry for the child at this index. */
  forkFailAt: number | undefined;
  #n = 0;
  #pid = 1000;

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
      method,
      path: url.pathname,
      query: url.searchParams,
    });
    if (url.hostname.endsWith(`.${DOMAIN}`)) {
      return new Response(
        `port ${url.hostname} ${url.pathname} token=${headers.get("e2b-traffic-access-token")}`
      );
    }
    if (url.origin !== API) {
      return err(404, "unknown_route");
    }
    if (headers.get("authorization") !== `Bearer ${KEY}`) {
      return err(401, "unauthenticated", "missing or invalid API key");
    }
    return this.route(method, url.pathname, url.searchParams, body);
  };

  answer(fb: FakeBox) {
    const { sandboxID, templateID, domain, trafficAccessToken, region } = fb.sb;
    return {
      class: "standard",
      clientID: "c1",
      domain,
      envdVersion: "0.2.0",
      region,
      sandboxID,
      templateID,
      trafficAccessToken,
      volumeMounts: fb.sb.volumeMounts ?? [],
    };
  }

  async newBox(body: any, box?: DriverHandle<MemoryRaw>): Promise<FakeBox> {
    const id = `sbx${String(++this.#n).padStart(6, "0")}`;
    let fromSnapshot: string | undefined;
    if (body.snapshot) {
      fromSnapshot = this.snapshots.get(body.snapshot)?.ref.id;
    }
    const b =
      box ??
      (await this.mem.create(
        { env: body.envVars ?? {}, ...(fromSnapshot ? { fromSnapshot } : {}) },
        this.ctx
      ));
    const now = new Date();
    const fb: FakeBox = {
      box: b,
      killed: false,
      ports: new Map(),
      sb: {
        cpuCount: body.vcpus ?? 4,
        diskSizeMB: 52_224,
        domain: DOMAIN,
        endAt: new Date(
          now.getTime() + (body.timeout ?? 300) * 1000
        ).toISOString(),
        memoryMB: body.memory_mib ?? 8192,
        metadata: body.metadata ?? {},
        region: body.region ?? "ash",
        sandboxID: id,
        startedAt: now.toISOString(),
        state: "running",
        templateID: body.templateID ?? "default",
        trafficAccessToken: `tat_${id}`,
        volumeMounts: body.volumeMounts,
      },
    };
    this.boxes.set(id, fb);
    this.cmds.set(id, new Map());
    return fb;
  }

  async route(
    method: string,
    p: string,
    q: URLSearchParams,
    body: any
  ): Promise<Response> {
    let m: RegExpMatchArray | null;
    if (p === "/sandboxes" && method === "POST") {
      if (this.keyInFlight > 0) {
        this.keyInFlight--;
        if (this.boxes.size === 0) {
          await this.newBox(body);
        }
        return err(409, "conflict", "idempotency key in flight", {
          "retry-after": "0",
        });
      }
      if (this.imageBuilding > 0 && body.image) {
        this.imageBuilding--;
        return err(202, "image_building", "preparing image", {
          "retry-after": "0",
        });
      }
      for (const vm of body.volumeMounts ?? []) {
        if (
          ![...this.volumes.values()].some(
            (v) => v.volumeID === vm.name || v.name === vm.name
          )
        ) {
          return err(404, "volume_not_found");
        }
      }
      return json(this.answer(await this.newBox(body)), 201);
    }
    if (p === "/sandboxes" && method === "GET") {
      const states = (q.get("state") ?? "running").split(",");
      const md = q.get("metadata");
      const want = md ? Object.fromEntries(new URLSearchParams(md)) : {};
      let out = [...this.boxes.values()]
        .filter((f) => !f.killed && states.includes(f.sb.state))
        .filter((f) =>
          Object.entries(want).every(([k, v]) => f.sb.metadata[k] === v)
        )
        .map((f) => f.sb);
      const limit = q.get("limit");
      if (limit) {
        out = out.slice(0, Number(limit));
      }
      return json(out);
    }
    if ((m = p.match(/^\/sandboxes\/([^/]+)(?:\/(.+))?$/))) {
      const fb = this.boxes.get(decodeURIComponent(m[1]!));
      if (!fb) {
        return err(404, "not_found", "sandbox not found");
      }
      if (fb.killed) {
        return err(410, "sandbox_ended", "sandbox was killed");
      }
      return this.sandboxRoute(fb, method, m[2] ?? "", q, body);
    }
    if ((m = p.match(/^\/snapshots\/([^/]+)$/)) && method === "DELETE") {
      const name = decodeURIComponent(m[1]!);
      return this.snapshots.delete(name) ? none() : err(404, "not_found");
    }
    if (p === "/volumes" && method === "POST") {
      if ([...this.volumes.values()].some((v) => v.name === body.name)) {
        return err(409, "name_taken");
      }
      const v: StyneVolume = {
        createdAt: "2026-12-01T00:00:00Z",
        name: body.name,
        region: body.region ?? "ash",
        sizeMB: body.sizeMB ?? 10_240,
        state: "available",
        token: "vtok",
        volumeID: `vol_${++this.#n}`,
      };
      this.volumes.set(v.volumeID, v);
      return json(v, 201);
    }
    if (p === "/volumes" && method === "GET") {
      return json([...this.volumes.values()]);
    }
    if ((m = p.match(/^\/volumes\/([^/]+)$/))) {
      const key = decodeURIComponent(m[1]!);
      const v = [...this.volumes.values()].find(
        (x) => x.volumeID === key || x.name === key
      );
      if (!v) {
        return err(404, "volume_not_found");
      }
      if (method === "DELETE") {
        const busy = [...this.boxes.values()].some(
          (f) =>
            !f.killed &&
            f.sb.volumeMounts?.some(
              (vm) => vm.name === v.volumeID || vm.name === v.name
            )
        );
        if (busy) {
          return err(409, "volume_busy");
        }
        this.volumes.delete(v.volumeID);
        return none();
      }
      return json(v);
    }
    return err(404, "unknown_route", `unexpected ${method} ${p}`);
  }

  async sandboxRoute(
    fb: FakeBox,
    method: string,
    action: string,
    q: URLSearchParams,
    body: any
  ): Promise<Response> {
    const { box, sb } = fb;
    let m: RegExpMatchArray | null;
    switch (`${method} ${action}`) {
      case "GET ": {
        return json(sb);
      }
      case "DELETE ": {
        await box.destroy(this.ctx);
        fb.killed = true;
        return none();
      }
      case "POST connect": {
        if (sb.state === "paused") {
          await box.resume!(this.ctx);
          sb.state = "running";
        }
        return json(this.answer(fb), 200);
      }
      case "POST pause": {
        if (sb.state === "paused") {
          return err(409, "already_paused");
        }
        await box.pause!(this.ctx);
        sb.state = "paused";
        return none();
      }
      case "POST resume": {
        if (sb.state === "running") {
          return err(409, "already_running");
        }
        await box.resume!(this.ctx);
        sb.state = "running";
        return json(this.answer(fb), 201);
      }
      case "POST timeout": {
        sb.endAt = new Date(Date.now() + body.timeout * 1000).toISOString();
        return none();
      }
      case "PUT network": {
        return none();
      }
      case "GET metrics": {
        return json([
          {
            cpuCount: 4,
            cpuUsedPct: 1,
            diskTotal: 1024 * 1_048_576,
            diskUsed: 10 * 1_048_576,
            memTotal: 8192 * 1_048_576,
            memUsed: 256 * 1_048_576,
            timestamp: "2026-12-05T10:00:00Z",
          },
          {
            cpuCount: 4,
            cpuUsedPct: 12.5,
            diskTotal: 1024 * 1_048_576,
            diskUsed: 20 * 1_048_576,
            memTotal: 8192 * 1_048_576,
            memUsed: 512 * 1_048_576,
            timestamp: "2026-12-05T10:00:05Z",
          },
        ]);
      }
      case "POST fork": {
        const children = await box.fork!(body.count, this.ctx);
        const out = [];
        for (const [i, child] of children.entries()) {
          if (i === this.forkFailAt) {
            out.push({
              error: { code: 503, message: "no capacity for this child" },
            });
            continue;
          }
          const fbChild = await this.newBox(
            { metadata: { ...sb.metadata, ...body.metadata } },
            child
          );
          out.push({ sandbox: this.answer(fbChild) });
        }
        return json(out, 201);
      }
      case "POST exec": {
        return this.exec(fb, body, false);
      }
      case "POST commands": {
        if (!body.detached) {
          return this.exec(fb, body, false);
        }
        return this.exec(fb, body, true);
      }
      case "GET files": {
        const path = q.get("path")!;
        try {
          return new Response((await box.readFile(path, this.ctx)) as BodyInit);
        } catch {
          return err(404, "not_found", `no such file: ${path}`);
        }
      }
      case "PUT files": {
        await box.writeFile(
          q.get("path")!,
          new Uint8Array(body as Uint8Array),
          this.ctx
        );
        return none();
      }
      case "DELETE files": {
        try {
          await box.remove!(q.get("path")!, true, this.ctx);
        } catch {
          return err(404, "not_found");
        }
        return none();
      }
      case "POST ports": {
        fb.ports.set(body.port, body.public);
        return json({
          port: body.port,
          public: body.public,
          url: `https://${body.port}-${sb.sandboxID}.${DOMAIN}`,
        });
      }
      case "GET ports": {
        return json(
          [...fb.ports].map(([port, pub]) => ({
            port,
            public: pub,
            url: `https://${port}-${sb.sandboxID}.${DOMAIN}`,
          }))
        );
      }
      case "POST snapshots": {
        if (sb.volumeMounts?.length) {
          return err(409, "volume_mounted");
        }
        const ref = await box.snapshot!({ name: body.name }, this.ctx);
        const name = body.name ?? `snap-${ref.id}`;
        this.snapshots.set(name, { ref, sandboxID: sb.sandboxID });
        return json(
          {
            created: "2026-12-05T10:00:00Z",
            name,
            names: [name],
            sandboxID: sb.sandboxID,
            snapshotID: `sid_${ref.id}`,
            templateID: sb.templateID,
          },
          201
        );
      }
      case "POST rewind": {
        const snap = this.snapshots.get(body.checkpoint);
        if (!snap) {
          return err(404, "not_found");
        }
        await box.restoreSnapshot!(snap.ref.id, this.ctx);
        return none();
      }
      default: {
        break;
      }
    }
    if ((m = action.match(/^ports\/(\d+)$/)) && method === "DELETE") {
      fb.ports.delete(Number(m[1]));
      return none();
    }
    if ((m = action.match(/^commands\/(\d+)(?:\/(stream|input))?$/))) {
      const c = this.cmds.get(sb.sandboxID)!.get(Number(m[1]));
      if (!c) {
        return err(404, "not_found", "no such command");
      }
      if (method === "DELETE" && !m[2]) {
        if (c.done) {
          return err(409, "conflict", "command already ended");
        }
        await c.proc.kill(q.get("signal") === "9" ? "SIGKILL" : "SIGTERM");
        return none();
      }
      if (method === "GET" && m[2] === "stream") {
        return this.stream(c, Number(q.get("cursor") ?? 0));
      }
      if (method === "POST" && m[2] === "input") {
        if (body.data !== undefined) {
          await c.proc.writeStdin?.(enc.encode(body.data));
        }
        if (body.eof) {
          await c.proc.closeStdin?.();
        }
        return none();
      }
    }
    return err(404, "unknown_route", `unexpected ${method} ${action}`);
  }

  /** Run a start line on the memory box, recording NDJSON frames. */
  async exec(fb: FakeBox, body: any, detached: boolean): Promise<Response> {
    if (body.cmd !== "/bin/sh" || body.args?.[0] !== "-c") {
      return err(
        400,
        "invalid_argument",
        `unexpected start line ${JSON.stringify(body)}`
      );
    }
    const pid = ++this.#pid;
    const opts = {
      ...(body.cwd ? { cwd: body.cwd } : {}),
      ...(body.envs ? { env: body.envs } : {}),
    };
    const proc: DriverProcess = detached
      ? await fb.box.spawn!(body.args[1], opts, this.ctx)
      : { ...fb.box.exec(body.args[1], opts, this.ctx), id: String(pid) };
    let wake!: () => void;
    const c: Cmd = {
      changed: new Promise((r) => (wake = r)),
      done: false,
      frames: [{ started: { pid } }],
      proc,
      wake: () => {},
    };
    c.wake = () => {
      const w = wake;
      c.changed = new Promise((r) => (wake = r));
      w();
    };
    this.cmds.get(fb.sb.sandboxID)!.set(pid, c);
    let timedOut = false;
    const timer =
      body.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            void proc.kill("SIGKILL");
          }, body.timeoutMs);
    void (async () => {
      for await (const ev of proc as AsyncIterable<OutputEvent>) {
        if (ev.type === "exit") {
          if (timedOut) {
            c.frames.push({
              exit: { exitCode: null, signal: 9, timedOut: true },
            });
            c.frames.push({
              error: {
                code: 504,
                error_code: "command_timeout",
                message: "timed out",
              },
            });
          } else {
            c.frames.push({ exit: { exitCode: ev.exitCode, timedOut: false } });
          }
        } else {
          c.frames.push({ [ev.type]: b64(enc.encode(ev.data)) });
        }
        c.wake();
      }
      clearTimeout(timer);
      c.done = true;
      c.wake();
    })();
    if (detached) {
      return json({ commandId: `cmd_${pid}`, pid }, 202);
    }
    return this.stream(c, 0);
  }

  stream(c: Cmd, from: number): Response {
    let i = from;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        while (i >= c.frames.length && !c.done) {
          await c.changed;
        }
        if (i < c.frames.length) {
          const f = { ...c.frames[i], cursor: String(i + 1) };
          i++;
          controller.enqueue(enc.encode(`${JSON.stringify(f)}\n`));
          return;
        }
        controller.close();
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson" },
    });
  }
}

const make = (fake: FakeStyne, extra: StyneOptions = {}) =>
  styne({ apiKey: KEY, fetch: fake.fetch, ...extra });

const clientFor = (fake: FakeStyne, extra: StyneOptions = {}) =>
  createSandboxClient({ provider: make(fake, extra), telemetry: false });

const creates = (fake: FakeStyne) =>
  fake.requests
    .filter((r) => r.method === "POST" && r.path === "/sandboxes")
    .map((r) => {
      const { metadata, ...rest } = r.body;
      const { [IDEM_KEY]: _idem, ...meta } = metadata ?? {};
      return Object.keys(meta).length > 0 ? { ...rest, metadata: meta } : rest;
    });

const ndjsonResponse = (frames: unknown[]) =>
  new Response(frames.map((f) => `${JSON.stringify(f)}\n`).join(""));

describe("styne adapter (offline)", () => {
  it("declares truthful capabilities and flags", () => {
    const p = styne({ apiKey: KEY });
    expect(p.name).toBe("styne");
    expect(p.capabilities).toBe(STYNE_CAPS);
    expect(p.capabilities.fork).toBe("native");
    expect(p.capabilities.volumes).toBe("native");
    expect(p.capabilities.pty).toBe("unsupported");
    expect(p.capabilities.stop).toBe("unsupported");
    expect(p.flags.idempotency).toBe("best-effort");
    expect(p.flags.previewModel).toBe("subdomain");
    expect(p.flags.previewBrowserAuth).toBe(false);
    expect(p.flags.templateSources).toEqual(["image", "snapshot"]);
    expect(p.flags.limits?.maxPorts).toBe(32);
    expect(p.flags.sizes?.medium).toEqual({
      diskMB: 52_224,
      memoryMB: 8192,
      vcpus: 4,
    });
    expect(p.flags.specSupport?.gpu).toBe("rejected");
    expect(p.templates).toBeDefined();
    expect(p.volumes).toBeDefined();
  });

  it("passes the offline conformance suite through the fake API", async () => {
    const fake = new FakeStyne();
    const report = await runConformance(make(fake), {
      live: true,
      template: { source: { image: "python:3.12-slim" } },
      workdir: "/tmp",
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(report.checks.length).toBe(39);
  }, 60_000);

  it("maps a rich spec onto the create request", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake, { region: "ash" });
    await client.volumes!.create({ name: "data" });
    const vol = (await client.volumes!.get("data"))!;
    await client.create({
      env: { A: "1" },
      lifecycle: {
        idleTimeoutMs: 120_500,
        maxAgeMs: 3_600_000,
        onIdle: "destroy",
      },
      metadata: { team: "x" },
      name: "box",
      network: {
        cidrs: ["203.0.113.0/24"],
        deny: { domains: ["evil.example"] },
        domains: ["github.com"],
        mode: "allow-list",
      },
      resources: { memoryMB: 6000, vcpus: 2 },
      secrets: [{ name: "TOKEN", value: "s3cret" }],
      volumes: [{ id: vol.id, mountPath: "/data", readOnly: true }],
    });
    expect(creates(fake)[0]).toEqual({
      allow_internet_access: false,
      envVars: { A: "1", TOKEN: "s3cret" },
      idleTimeout: 121,
      metadata: { "sbox-name": "box", team: "x" },
      network: {
        allowOut: ["github.com", "203.0.113.0/24"],
        denyOut: ["evil.example"],
      },
      region: "ash",
      size: "default",
      timeout: 3600,
      volumeMounts: [{ name: vol.id, path: "/data", readOnly: true }],
    });
  });

  it("sends the right source fields for templates, images and snapshots", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    await client.create();
    await client.create({ resources: { vcpus: 2 }, template: "code" });
    await client.create({
      resources: { vcpus: 8 },
      template: "ghcr.io/acme/agent:1",
    });
    await client.create({
      lifecycle: { autoResume: true, idleTimeoutMs: 60_000, onIdle: "pause" },
      resources: { vcpus: 12 },
    });
    expect(creates(fake)).toEqual([
      {},
      { templateID: "code", vcpus: 2 },
      { image: "ghcr.io/acme/agent:1", imageOptions: { waitSeconds: 25 } },
      {
        idleTimeout: 60,
        lifecycle: { autoResume: true, onTimeout: "pause" },
        size: "xlarge",
        timeout: 60,
      },
    ]);
  });

  it("picks the smallest size that fits", () => {
    expect(pickSize({ vcpus: 1 })).toBe("small");
    expect(pickSize({ memoryMB: 4096 })).toBe("small");
    expect(pickSize({ memoryMB: 4097 })).toBe("default");
    expect(pickSize({ diskMB: 60_000 })).toBe("large");
    expect(pickSize({ vcpus: 16, memoryMB: 32_768 })).toBe("xlarge");
    expect(() => pickSize({ vcpus: 32 })).toThrow(/no Styne size fits/);
  });

  it("rejects what Styne cannot honor before any request", async () => {
    const fake = new FakeStyne();
    const p = make(fake);
    for (const spec of [
      { resources: { gpu: "H100" } },
      { lifecycle: { maxAgeMs: 2 * 86_400_000 } },
      { lifecycle: { idleTimeoutMs: 2 * 3_600_000 } },
      { lifecycle: { autoResume: true } },
      {
        lifecycle: { onIdle: "pause" as const },
        volumes: [{ id: "v", mountPath: "/data" }],
      },
      { secrets: [{ name: "VAULTED" }] },
      { secrets: [{ mode: "egress" as const, name: "X", value: "y" }] },
      {
        network: {
          inject: [
            { domains: ["api.openai.com"], headers: { authorization: "x" } },
          ],
          mode: "allow-all" as const,
        },
      },
      { env: { "BAD-KEY": "1" } },
    ]) {
      await expect(p.create(spec, fake.ctx)).rejects.toMatchObject({
        code: "Validation",
      });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("needs an API key", async () => {
    const prev = process.env.STYNE_API_KEY;
    delete process.env.STYNE_API_KEY;
    try {
      const fake = new FakeStyne();
      const p = styne({ fetch: fake.fetch });
      await expect(p.create({}, fake.ctx)).rejects.toMatchObject({
        code: "Unauthorized",
      });
    } finally {
      if (prev !== undefined) {
        process.env.STYNE_API_KEY = prev;
      }
    }
  });

  it("maps a bad key to Unauthorized via verify()", async () => {
    const fake = new FakeStyne();
    const client = createSandboxClient({
      provider: styne({ apiKey: "wrong", fetch: fake.fetch }),
      telemetry: false,
    });
    const res = await client.verify();
    expect(res.ok).toBe(false);
    expect(res.ok ? undefined : res.error.code).toBe("Unauthorized");
  });

  it("is idempotent on retried creates with the same key", async () => {
    const fake = new FakeStyne();
    const p = make(fake);
    const ctx = { attempt: 1, fetch: fake.fetch, idempotencyKey: "k1" };
    const a = await p.create({}, ctx);
    const b = await p.create({}, { ...ctx, attempt: 2 });
    expect(b.id).toBe(a.id);
    expect(fake.boxes.size).toBe(1);
    const post = fake.requests.find(
      (r) => r.method === "POST" && r.path === "/sandboxes"
    )!;
    expect(post.body.metadata[IDEM_KEY]).toMatch(/^[0-9a-f]{32}$/);
    expect(post.headers.get("idempotency-key")).toBe(
      `sbox-${post.body.metadata[IDEM_KEY]}`
    );
    // The marker never leaks into user metadata.
    expect((await a.getInfo(ctx)).metadata).toEqual({});
  });

  it("repeats a create while Styne prepares a new image", async () => {
    const fake = new FakeStyne();
    fake.imageBuilding = 2;
    const sb = await clientFor(fake).create({ template: "python:3.12-slim" });
    expect(sb.id).toMatch(/^sbx/);
    expect(creates(fake)).toHaveLength(3);
    // Each repeat carries its own key, so a stored 202 is never replayed.
    const keys = fake.requests
      .filter((r) => r.method === "POST" && r.path === "/sandboxes")
      .map((r) => r.headers.get("idempotency-key"));
    expect(new Set(keys).size).toBe(3);
    expect(keys[1]).toBe(`${keys[0]}-1`);
  });

  it("waits out its own in-flight key and adopts that sandbox", async () => {
    const fake = new FakeStyne();
    fake.keyInFlight = 1;
    const p = make(fake);
    const sb = await p.create(
      {},
      { attempt: 1, fetch: fake.fetch, idempotencyKey: "k-race" }
    );
    expect(fake.boxes.size).toBe(1);
    expect(sb.id).toBe([...fake.boxes.keys()][0]);
    expect(creates(fake)).toHaveLength(1);
  });

  it("does not wait on a 409 without an idempotency key", async () => {
    const fake = new FakeStyne();
    fake.keyInFlight = 1;
    await expect(make(fake).create({}, fake.ctx)).rejects.toBeInstanceOf(
      StyneApiError
    );
  });

  it("times out waiting for an image", async () => {
    const fake = new FakeStyne();
    fake.imageBuilding = 1000;
    const p = make(fake, { imageWaitMs: 0 });
    await expect(
      p.create({ template: "python:3.12" }, fake.ctx)
    ).rejects.toMatchObject({
      code: "Timeout",
    });
  });

  it("streams exec output, decodes split UTF-8 and maps signals", async () => {
    const snow = enc.encode("☃\n");
    const frames = [
      { started: { pid: 7 } },
      { stdout: b64(snow.subarray(0, 1)) },
      { stdout: b64(snow.subarray(1)) },
      { stderr: b64(enc.encode("warn\n")) },
      { exit: { exitCode: null, signal: 15, timedOut: false } },
    ];
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    const execOnly: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url
      );
      if (url.pathname.endsWith("/exec")) {
        return ndjsonResponse(frames);
      }
      return fake.fetch(input, init);
    };
    const c2 = createSandboxClient({
      provider: styne({ apiKey: KEY, fetch: execOnly }),
      telemetry: false,
    });
    const again = await c2.connect(sb.id);
    const r = await again.commands.run("anything");
    expect(r.stdout).toBe("☃\n");
    expect(r.stderr).toBe("warn\n");
    expect(r.exitCode).toBe(143);
  });

  it("sends cwd, env, user and timeout natively", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    await sb.commands.run("pwd", {
      cwd: "/tmp",
      env: { X: "1" },
      timeoutMs: 5000,
      user: "root",
    });
    const exec = fake.requests.find((r) => r.path.endsWith("/exec"))!;
    expect(exec.body).toEqual({
      args: ["-c", "pwd"],
      cmd: "/bin/sh",
      cwd: "/tmp",
      envs: { X: "1" },
      timeoutMs: 5000,
      user: "root",
    });
  });

  it("turns a server-side timeout into a Timeout error", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    const execOnly: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url
      );
      if (url.pathname.endsWith("/exec")) {
        return ndjsonResponse([
          { started: { pid: 9 } },
          { exit: { exitCode: null, signal: 9, timedOut: true } },
          {
            error: {
              code: 504,
              error_code: "command_timeout",
              message: "command timed out",
            },
          },
        ]);
      }
      return fake.fetch(input, init);
    };
    const c2 = createSandboxClient({
      provider: styne({ apiKey: KEY, fetch: execOnly }),
      telemetry: false,
    });
    const again = await c2.connect(sb.id);
    await expect(again.commands.run("sleep 9")).rejects.toMatchObject({
      code: "Timeout",
    });
  });

  it("kills a detached command with the mapped signal and writes stdin as text", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    const p = await sb.commands.spawn("sleep 30");
    await p.writeStdin("hello");
    await p.closeStdin();
    await sb.commands.kill(p.id, "SIGTERM");
    await p.wait().catch(() => undefined);
    const inputs = fake.requests
      .filter((r) => r.path.endsWith("/input"))
      .map((r) => r.body);
    expect(inputs).toEqual([{ data: "hello" }, { eof: true }]);
    const kill = fake.requests.find(
      (r) => r.method === "DELETE" && /\/commands\/\d+$/.test(r.path)
    )!;
    expect(kill.query.get("signal")).toBe("15");
    const start = fake.requests.find(
      (r) => r.path.endsWith("/commands") && r.method === "POST"
    )!;
    expect(start.body).toMatchObject({ detached: true, stdin: true });
    // A second kill of an ended command is NotFound.
    await expect(sb.commands.kill(p.id)).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("maps signal names", () => {
    expect(toSignal(undefined)).toBe("9");
    expect(toSignal("SIGKILL")).toBe("9");
    expect(toSignal("term")).toBe("15");
    expect(toSignal("15")).toBe("15");
    expect(() => toSignal("SIGINT")).toThrow(/TERM or KILL/);
  });

  it("exposes token-gated and public ports, and proxies with the token", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    const priv = await sb.ports!.expose(3000, { visibility: "private" });
    expect(priv.url).toBe(`https://3000-${sb.id}.${DOMAIN}`);
    expect(priv.auth).toEqual({
      headers: { "e2b-traffic-access-token": `tat_${sb.id}` },
      type: "header",
    });
    const pub = await sb.ports!.expose(8080);
    expect(pub.auth).toEqual({ type: "public" });
    expect((await sb.ports!.list()).map((x) => x.port).toSorted()).toEqual([
      3000, 8080,
    ]);
    await sb.ports!.unexpose(8080);
    expect((await sb.ports!.list()).map((x) => x.port)).toEqual([3000]);
    const res = await sb.ports!.fetch(3000, "/health");
    expect(await res.text()).toBe(
      `port 3000-${sb.id}.${DOMAIN} /health token=tat_${sb.id}`
    );
  });

  it("replaces egress rules on a running sandbox", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    await sb.network!.setEgressPolicy({
      domains: ["pypi.org"],
      mode: "allow-list",
    });
    await sb.network!.setEgressPolicy({
      deny: { cidrs: ["10.0.0.0/8"] },
      mode: "allow-all",
    });
    await sb.network!.setEgressPolicy({ mode: "block-all" });
    expect(
      fake.requests.filter((r) => r.method === "PUT").map((r) => r.body)
    ).toEqual([
      { allowInternetAccess: false, allowOut: ["pypi.org"], denyOut: [] },
      { allowInternetAccess: true, allowOut: [], denyOut: ["10.0.0.0/8"] },
      { allowInternetAccess: false, allowOut: [], denyOut: [] },
    ]);
  });

  it("maps egress policies for create and live updates", () => {
    expect(toCreateNetwork({ mode: "allow-all" })).toEqual({});
    expect(toCreateNetwork({ mode: "block-all" })).toEqual({
      allow_internet_access: false,
    });
    expect(
      toCreateNetwork({ deny: { domains: ["x.com"] }, mode: "allow-all" })
    ).toEqual({
      network: { denyOut: ["x.com"] },
    });
    expect(
      toNetworkRules({ cidrs: ["1.2.3.4/32"], mode: "allow-list" })
    ).toEqual({
      allowInternetAccess: false,
      allowOut: ["1.2.3.4/32"],
      denyOut: [],
    });
  });

  it("snapshots, boots from a snapshot, rewinds and deletes", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    const sb = await client.create();
    await sb.files.write("/tmp/a.txt", "one");
    const snap = await sb.snapshots!.create({ name: "base" });
    expect(snap).toMatchObject({
      id: "base",
      includesMemory: true,
      name: "base",
      provider: "styne",
    });
    const child = await client.create({ fromSnapshot: snap });
    expect(await (await child.files.read("/tmp/a.txt")).text()).toBe("one");
    expect(creates(fake).at(-1)).toEqual({ snapshot: "base" });
    await sb.files.write("/tmp/a.txt", "two");
    await sb.snapshots!.restore(snap);
    expect(await (await sb.files.read("/tmp/a.txt")).text()).toBe("one");
    await sb.snapshots!.delete(snap);
    expect(fake.snapshots.has("base")).toBe(false);
  });

  it("forks, and kills the started children when one fails", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    await sb.files.write("/tmp/f.txt", "parent");
    const kids = await sb.fork({ count: 2 });
    expect(kids).toHaveLength(2);
    expect(await (await kids[1]!.files.read("/tmp/f.txt")).text()).toBe(
      "parent"
    );
    expect(fake.requests.find((r) => r.path.endsWith("/fork"))!.body).toEqual({
      count: 2,
    });
    fake.forkFailAt = 1;
    await expect(sb.fork({ count: 3 })).rejects.toThrow(/no capacity/);
    const live = [...fake.boxes.values()].filter((f) => !f.killed);
    expect(live).toHaveLength(3); // parent + the two from the first fork
  });

  it("pauses with the configured tier and treats repeats as done", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake, { pauseTier: "standby" }).create();
    await sb.pause();
    await sb.pause();
    expect((await sb.getInfo()).state).toBe("paused");
    await sb.resume();
    await sb.resume();
    expect((await sb.getInfo()).state).toBe("running");
    expect(fake.requests.find((r) => r.path.endsWith("/pause"))!.body).toEqual({
      tier: "standby",
    });
  });

  it("sets a new lifetime in seconds", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    await sb.setTimeout(90_500);
    expect(
      fake.requests.find((r) => r.path.endsWith("/timeout"))!.body
    ).toEqual({ timeout: 91 });
    await expect(sb.setTimeout(2 * 86_400_000)).rejects.toMatchObject({
      code: "Validation",
    });
  });

  it("reads the newest metrics sample in MiB", async () => {
    const fake = new FakeStyne();
    const sb = await clientFor(fake).create();
    const m = await sb.metrics();
    expect(m).toMatchObject({
      cpuPercent: 12.5,
      diskTotalMB: 1024,
      diskUsedMB: 20,
      memoryTotalMB: 8192,
      memoryUsedMB: 512,
    });
    expect(m.timestamp.toISOString()).toBe("2026-12-05T10:00:05.000Z");
  });

  it("reports a killed sandbox as destroyed and destroys twice quietly", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    const sb = await client.create();
    await sb.destroy();
    await sb.destroy();
    expect((await sb.getInfo()).state).toBe("destroyed");
    await expect(client.connect("sbx-missing")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("lists running and paused sandboxes with metadata filters", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    const a = await client.create({ metadata: { team: "a" } });
    const b = await client.create({ metadata: { team: "b" } });
    await b.pause();
    const all: string[] = [];
    for await (const i of client.list()) {
      all.push(i.id);
    }
    expect(all.toSorted()).toEqual([a.id, b.id].toSorted());
    const paused: string[] = [];
    for await (const i of client.list({ state: "paused" })) {
      paused.push(i.id);
    }
    expect(paused).toEqual([b.id]);
    const teamA: string[] = [];
    for await (const i of client.list({ metadata: { team: "a" } })) {
      teamA.push(i.id);
    }
    expect(teamA).toEqual([a.id]);
    const listed = fake.requests.filter(
      (r) => r.method === "GET" && r.path === "/sandboxes"
    );
    expect(listed.at(-1)!.query.get("metadata")).toBe("team=a");
    expect(listed.at(-1)!.query.get("state")).toBe("running,paused");
    for await (const _ of client.list({ state: "stopped" })) {
      throw new Error("Styne has no stopped sandboxes");
    }
  });

  it("manages volumes", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    const v = await client.volumes!.create({
      name: "cache",
      region: "ash",
      sizeMB: 2048,
    });
    expect(v).toMatchObject({ name: "cache", region: "ash", sizeMB: 2048 });
    expect(await client.volumes!.get("missing")).toBeUndefined();
    const listed = [];
    for await (const x of client.volumes!.list()) {
      listed.push(x.name);
    }
    expect(listed).toEqual(["cache"]);
    const sb = await client.create({
      volumes: [{ id: v.id, mountPath: "/cache" }],
    });
    await expect(client.volumes!.delete(v.id)).rejects.toMatchObject({
      code: "Conflict",
    });
    await expect(sb.snapshots!.create()).rejects.toMatchObject({
      code: "Conflict",
    });
    await sb.destroy();
    await client.volumes!.delete(v.id);
    expect(fake.volumes.size).toBe(0);
  });

  it("builds self-describing templates from images and snapshots", async () => {
    const fake = new FakeStyne();
    const client = clientFor(fake);
    const plain = await client.templates!.build({
      source: { image: "node:22" },
    });
    expect(plain.id).toBe("node:22");
    const rich = await client.templates!.build({
      env: { NODE_ENV: "production" },
      readyCmd: "cat /tmp/ready",
      source: { image: "node:22" },
      startCmd: "touch /tmp/ready",
    });
    expect(rich.id.startsWith("sbox-tpl:")).toBe(true);
    expect(decodeTemplate(rich.id)).toEqual({
      env: { NODE_ENV: "production" },
      image: "node:22",
      readyCmd: "cat /tmp/ready",
      startCmd: "touch /tmp/ready",
    });
    const sb = await client.create({ template: rich });
    expect(await (await sb.files.read("/tmp/ready")).text()).toBe("");
    expect(creates(fake).at(-1)).toMatchObject({
      envVars: { NODE_ENV: "production" },
      image: "node:22",
    });
    await expect(
      client.templates!.build({ source: { dockerfile: "FROM node:22\n" } })
    ).rejects.toMatchObject({ code: "NotSupported" });
    await expect(
      client.templates!.build({ source: { image: "node:22" }, workdir: "/app" })
    ).rejects.toMatchObject({ code: "Validation" });
  });

  it("round-trips template ids", () => {
    expect(encodeTemplate({ image: "python:3.12" })).toBe("python:3.12");
    expect(decodeTemplate("python:3.12")).toEqual({ image: "python:3.12" });
    expect(decodeTemplate("base")).toEqual({ templateID: "base" });
    const id = encodeTemplate({ snapshot: "warm" });
    expect(decodeTemplate(id)).toEqual({ snapshot: "warm" });
    expect(() => decodeTemplate("sbox-tpl:%%%")).toThrow(/malformed/);
  });

  it("maps states", () => {
    expect(mapStyneState("running")).toBe("running");
    expect(mapStyneState("paused")).toBe("paused");
    expect(mapStyneState("pausing")).toBe("suspending");
    expect(mapStyneState("weird")).toBe("unknown");
  });

  it("maps Styne errors by error_code, then status", () => {
    const code = (status: number, c?: string, retryAfter?: number) =>
      mapStyneError(new StyneApiError(status, c, "x", { retryAfter }));
    expect(code(401, "unauthenticated")?.code).toBe("Unauthorized");
    expect(code(403, "permission_denied")?.code).toBe("Unauthorized");
    expect(code(410, "sandbox_timeout")?.code).toBe("NotFound");
    expect(code(404, "volume_not_found")?.code).toBe("NotFound");
    expect(code(402, "plan_required")).toMatchObject({
      code: "QuotaExceeded",
      retryable: false,
    });
    expect(code(429, "limit_concurrent")).toMatchObject({
      code: "QuotaExceeded",
      retryable: true,
    });
    expect(code(429, "quota_exceeded")).toMatchObject({
      code: "QuotaExceeded",
      retryable: false,
    });
    expect(code(429, "quota_exceeded", 30)).toMatchObject({
      code: "QuotaExceeded",
      retryable: true,
    });
    expect(code(409, "volume_mounted")?.code).toBe("Conflict");
    expect(code(400, "invalid_argument")?.code).toBe("Validation");
    expect(code(422)?.code).toBe("Validation");
    expect(code(504, "deadline_exceeded")?.code).toBe("Timeout");
    expect(code(503, "capacity")).toMatchObject({
      code: "Provider",
      retryable: true,
    });
    expect(code(500, "image_build_failed")).toMatchObject({
      code: "Provider",
      retryable: false,
    });
    expect(code(502)).toMatchObject({ code: "Provider", retryable: true });
    expect(code(418)).toBeUndefined();
    expect(mapStyneError(new Error("x"))).toBeUndefined();
    const se = new SandboxError("Conflict", "kept");
    expect(mapStyneError(se)).toBe(se);
  });

  it("parses both error envelopes from the wire", async () => {
    const v1Style: typeof fetch = async () =>
      Response.json(
        { error: { code: "not_found", message: "vm not found", status: 404 } },
        { status: 404 }
      );
    const p = styne({ apiKey: KEY, fetch: v1Style });
    const err1 = await Promise.resolve(
      p.connect("x", { attempt: 1, fetch: v1Style })
    ).catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(StyneApiError);
    expect(mapStyneError(err1)).toMatchObject({
      code: "NotFound",
      status: 404,
    });
    const limit: typeof fetch = async () =>
      Response.json(
        { code: 429, error: "limit_rate_minute", message: "slow down" },
        { headers: { "retry-after": "12" }, status: 429 }
      );
    const p2 = styne({ apiKey: KEY, fetch: limit });
    const err2 = (await Promise.resolve(
      p2.connect("x", { attempt: 1, fetch: limit })
    ).catch((e: unknown) => e)) as StyneApiError;
    expect(err2.code).toBe("limit_rate_minute");
    expect(err2.retryAfter).toBe(12);
    expect(mapStyneError(err2)).toMatchObject({
      code: "QuotaExceeded",
      retryable: true,
    });
  });
});
