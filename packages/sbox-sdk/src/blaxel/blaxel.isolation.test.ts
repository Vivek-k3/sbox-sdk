/**
 * Credential isolation for the Blaxel adapter, against the REAL `@blaxel/core`.
 *
 * Two providers with different (fake) API keys share this process. A stubbed
 * `fetch` plays the Blaxel API: it delays every answer so calls overlap, and
 * records the credentials of every request. Each request is attributed to the
 * provider that caused it through AsyncLocalStorage, which the key in the
 * request cannot influence, so "request sent with the other provider's key"
 * is observable for every call path, including streams and background polls.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  CallContext,
  DriverExec,
  DriverHandle,
  OutputEvent,
  ResolvedSandboxSpec,
} from "../adapter/index.js";
import { blaxel } from "./index.js";

type Who = "a" | "b";

// Obviously fake credentials: nothing here is a real key.
const KEYS: Record<Who, string> = {
  a: "bl_fake_key_tenant_a",
  b: "bl_fake_key_tenant_b",
};
const WORKSPACES: Record<Who, string> = { a: "ws-a", b: "ws-b" };

const API = "https://api.blaxel.ai/v0";
const RUN_HOST = "run.blaxel.test";
const UPLOAD_HOST = "upload.blaxel.test";

/** Which provider the code currently running belongs to. */
const caller = new AsyncLocalStorage<Who>();
const as = <T>(who: Who, fn: () => T | Promise<T>): Promise<T> =>
  caller.run(who, async () => fn());

interface Seen {
  caller: Who | undefined;
  auth: string | null;
  workspace: string | null;
  method: string;
  url: string;
  plane: "control" | "data" | "upload" | "other";
}

interface Proc {
  pid: string;
  name: string;
  command: string;
  status: "running" | "completed";
  exitCode: number;
  stdout: string;
  stderr: string;
  logs: string;
  done: Promise<void>;
}

interface Rec {
  owner: Who;
  model: {
    metadata: {
      name: string;
      labels?: Record<string, string>;
      url: string;
      createdAt: string;
    };
    spec: Record<string, unknown>;
    status: string;
  };
  files: Map<string, Uint8Array>;
  procs: Map<string, Proc>;
  previews: Map<string, { port: number; public: boolean }>;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const enc = new TextEncoder();

function json(body: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
}

/** A Blaxel API that keeps each key's sandboxes apart and logs every request. */
class FakeBlaxel {
  log: Seen[] = [];
  store: Record<Who, Map<string, Rec>> = { a: new Map(), b: new Map() };
  gates = new Map<string, { promise: Promise<void>; open: () => void }>();
  counter = 0;

  gate(name: string) {
    let g = this.gates.get(name);
    if (!g) {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      g = { open, promise };
      this.gates.set(name, g);
    }
    return g;
  }

  tenantOf(auth: string | null): Who | undefined {
    for (const who of ["a", "b"] as const) {
      if (auth === `Bearer ${KEYS[who]}`) {
        return who;
      }
    }
    return undefined;
  }

  fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req ? req.url : String(input));
    const headers = new Headers(req ? req.headers : init?.headers);
    const method = (req ? req.method : (init?.method ?? "GET")).toUpperCase();
    let plane: Seen["plane"] = "other";
    if (url.href.startsWith(API)) {
      plane = "control";
    } else if (url.host === RUN_HOST) {
      plane = "data";
    } else if (url.host === UPLOAD_HOST) {
      plane = "upload";
    }
    const auth = headers.get("authorization");
    this.log.push({
      auth,
      caller: caller.getStore(),
      method,
      plane,
      url: url.href,
      workspace: headers.get("x-blaxel-workspace"),
    });
    // Every answer is late, so concurrent calls are in flight together.
    await sleep(1 + Math.floor(Math.random() * 6));
    if (plane === "upload") {
      return this.upload(url);
    }
    const tenant = this.tenantOf(auth);
    if (!tenant) {
      return json({ code: 401, message: "invalid token" }, 401);
    }
    if (plane === "control") {
      return this.control(tenant, method, url, req);
    }
    if (plane === "data") {
      return this.data(tenant, method, url, headers, req, init);
    }
    return json({ code: 404, message: "unknown host" }, 404);
  };

  record(owner: Who, name: string, body: Rec["model"] | undefined): Rec {
    const rec: Rec = {
      files: new Map(),
      model: {
        metadata: {
          createdAt: new Date().toISOString(),
          labels: body?.metadata?.labels,
          name,
          url: `https://${RUN_HOST}/${WORKSPACES[owner]}/${name}`,
        },
        spec: body?.spec ?? {},
        status: "DEPLOYED",
      },
      owner,
      previews: new Map(),
      procs: new Map(),
    };
    this.store[owner].set(name, rec);
    return rec;
  }

  async control(
    tenant: Who,
    method: string,
    url: URL,
    req: Request | undefined
  ): Promise<Response> {
    const mine = this.store[tenant];
    const path = url.pathname.slice("/v0".length);
    const seg = path.split("/").filter(Boolean);
    const notFound = (what: string) =>
      json({ code: 404, message: `${what} not found` }, 404);
    if (seg[0] !== "sandboxes") {
      return notFound(path);
    }
    const upload = url.searchParams.get("upload") === "true";
    if (seg.length === 1) {
      if (method === "GET") {
        const q = url.searchParams.get("q");
        const all = [...mine.values()]
          .map((r) => r.model)
          .filter(
            (m) =>
              !q ||
              m.metadata.name.includes(q) ||
              Object.values(m.metadata.labels ?? {}).includes(q)
          );
        return json(all);
      }
      if (method === "POST") {
        const body = (await req!.json()) as Rec["model"];
        const name = body.metadata?.name ?? `auto-${++this.counter}`;
        const existing = mine.get(name);
        if (existing) {
          return url.searchParams.get("createIfNotExist") === "true"
            ? json(existing.model)
            : json(
                { code: 409, message: `sandbox ${name} already exists` },
                409
              );
        }
        const rec = this.record(tenant, name, body);
        if (upload) {
          rec.model.status = "UPLOADING";
          return json(rec.model, 200, {
            "x-blaxel-upload-url": `https://${UPLOAD_HOST}/${tenant}/${name}?X-Amz-SignedHeaders=host`,
          });
        }
        return json(rec.model);
      }
    }
    const rec = mine.get(seg[1]!);
    if (!rec) {
      return notFound(`sandbox ${seg[1]}`);
    }
    if (seg.length === 2) {
      if (method === "GET") {
        const snapshot = { ...rec.model };
        if (rec.model.status === "BUILDING") {
          rec.model.status = "DEPLOYED"; // the next read sees the build done
        }
        return json(snapshot);
      }
      if (method === "DELETE") {
        mine.delete(seg[1]!);
        return json(rec.model);
      }
      if (method === "PUT") {
        const body = (await req!.json()) as Rec["model"];
        rec.model.metadata.labels = body.metadata?.labels;
        rec.model.spec = body.spec ?? rec.model.spec;
        return json(rec.model);
      }
    }
    if (seg[2] === "previews") {
      const previewUrl = (name: string) =>
        `https://${name}--${rec.model.metadata.name}.preview.blaxel.test`;
      const view = (name: string) => ({
        metadata: { name, resourceName: rec.model.metadata.name },
        spec: { ...rec.previews.get(name)!, url: previewUrl(name) },
      });
      if (seg.length === 3 && method === "GET") {
        return json([...rec.previews.keys()].map(view));
      }
      if (seg.length === 3 && method === "POST") {
        const body = (await req!.json()) as {
          metadata: { name: string };
          spec: { port: number; public: boolean };
        };
        rec.previews.set(body.metadata.name, body.spec);
        return json(view(body.metadata.name));
      }
      if (seg.length === 4 && method === "GET") {
        return rec.previews.has(seg[3]!)
          ? json(view(seg[3]!))
          : notFound(`preview ${seg[3]}`);
      }
      if (seg[4] === "tokens" && method === "GET") {
        return json([]);
      }
      if (seg[4] === "tokens" && method === "POST") {
        const body = (await req!.json()) as { spec: { expiresAt: string } };
        return json({
          metadata: { name: "token" },
          spec: { expiresAt: body.spec.expiresAt, token: `tok-${tenant}` },
        });
      }
    }
    return notFound(path);
  }

  upload(url: URL): Response {
    const [who, name] = url.pathname.split("/").filter(Boolean);
    const rec = this.store[who as Who]?.get(name!);
    if (!rec) {
      return json({ message: "no such upload" }, 404);
    }
    rec.model.status = "BUILDING";
    return new Response(null, { status: 200 });
  }

  async data(
    tenant: Who,
    method: string,
    url: URL,
    headers: Headers,
    req: Request | undefined,
    init: RequestInit | undefined
  ): Promise<Response> {
    // Path parameters arrive percent-encoded (`/filesystem/%2Ftmp%2Fa.txt`).
    const seg = decodeURIComponent(url.pathname).split("/").filter(Boolean);
    const [workspace, name, area] = seg;
    const rest = seg.slice(3);
    // A sandbox answers only its own workspace's key, like the real edge.
    const rec = this.store[tenant].get(name!);
    if (workspace !== WORKSPACES[tenant] || !rec) {
      return json({ error: "forbidden" }, 403);
    }
    const tag = `${rec.owner}/${name}`;

    if (area === "port") {
      return new Response(`${tag} port ${rest[0]} /${rest.slice(1).join("/")}`);
    }

    if (area === "filesystem") {
      const path = `/${rest.join("/")}`;
      if (method === "PUT") {
        // multipart upload = a file; a JSON body = mkdir
        const form = init?.body instanceof FormData ? init.body : undefined;
        if (form) {
          const file = form.get("file") as Blob;
          rec.files.set(path, new Uint8Array(await file.arrayBuffer()));
        }
        return json({ message: "ok", path });
      }
      if (method === "GET") {
        const data = rec.files.get(path);
        if ((headers.get("accept") ?? "").includes("octet-stream")) {
          return data
            ? new Response(data as BodyInit, {
                headers: { "content-type": "application/octet-stream" },
              })
            : json({ error: "file not found" }, 404);
        }
        if (data) {
          return json({ error: `${path} is not a directory` }, 400);
        }
        const prefix = path === "/" ? "/" : `${path}/`;
        return json({
          files: [...rec.files.keys()]
            .filter((p) => p.startsWith(prefix))
            .map((p) => ({ name: p.slice(prefix.length), path: p, size: 1 })),
          name: path,
          path,
          subdirectories: [],
        });
      }
      if (method === "DELETE") {
        rec.files.delete(path);
        return json({ message: "ok" });
      }
    }

    if (area === "process") {
      const view = (p: Proc) => {
        const { done: _done, ...rest2 } = p;
        return rest2;
      };
      if (rest.length === 0 && method === "POST") {
        const body = (await req!.json()) as {
          command: string;
          name?: string;
          waitForCompletion?: boolean;
        };
        const [verb, arg = ""] = body.command.split(" ");
        const gate = verb === "hold" ? this.gate(arg) : undefined;
        const first = verb === "hold" ? "holding\n" : `${tag}: ${arg}\n`;
        const pid = String(++this.counter);
        const proc: Proc = {
          command: body.command,
          done: Promise.resolve(),
          exitCode: 0,
          logs: first,
          name: body.name ?? pid,
          pid,
          status: "running",
          stderr: "",
          stdout: first,
        };
        proc.done = (gate?.promise ?? Promise.resolve()).then(() => {
          proc.status = "completed";
        });
        rec.procs.set(proc.name, proc);
        if (!body.waitForCompletion) {
          return json(view(proc));
        }
        // Streamed exec: the response stays open until the command ends.
        const stream = new ReadableStream<Uint8Array>({
          async start(c) {
            c.enqueue(
              enc.encode(`${JSON.stringify({ data: first, type: "stdout" })}\n`)
            );
            await proc.done;
            c.enqueue(
              enc.encode(
                `${JSON.stringify({ data: JSON.stringify(view(proc)), type: "result" })}\n`
              )
            );
            c.close();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      if (rest.length === 0 && method === "GET") {
        return json([...rec.procs.values()].map(view));
      }
      const proc = rec.procs.get(rest[0] ?? "");
      if (!proc) {
        return json({ error: "process not found" }, 404);
      }
      if (rest[1] === "logs" && rest[2] === "stream") {
        // What was written so far, then the stream ends: the SDK moves on to
        // long-polling `/wait`, which is the background poll under test.
        return new Response(`stdout:${proc.stdout}`, {
          headers: { "content-type": "text/plain" },
        });
      }
      if (rest[1] === "wait") {
        await Promise.race([proc.done, sleep(40)]);
        return json(view(proc));
      }
      if (rest[1] === "kill" || method === "DELETE") {
        return json({ message: "killed" });
      }
      return json(view(proc));
    }
    return json({ error: `unknown route ${url.pathname}` }, 404);
  }

  /** Requests that did not carry the key and workspace of their caller. */
  crossings(): Seen[] {
    return this.log.filter(
      (e) =>
        e.plane !== "upload" &&
        (e.caller === undefined ||
          e.auth !== `Bearer ${KEYS[e.caller]}` ||
          e.workspace !== WORKSPACES[e.caller])
    );
  }

  count(who: Who, plane: Seen["plane"]): number {
    return this.log.filter((e) => e.caller === who && e.plane === plane).length;
  }
}

function describeCrossings(seen: Seen[]): string[] {
  return seen.map(
    (e) =>
      `${e.method} ${e.url} for provider ${e.caller ?? "?"} sent workspace ${e.workspace ?? "none"}`
  );
}

const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });

const spec = (name: string, who: Who): ResolvedSandboxSpec =>
  ({ metadata: { owner: who }, name }) as ResolvedSandboxSpec;

async function output(run: DriverExec | AsyncIterable<OutputEvent>) {
  let stdout = "";
  let exitCode: number | undefined;
  for await (const ev of run) {
    if (ev.type === "stdout") {
      stdout += ev.data;
    } else if (ev.type === "exit") {
      exitCode = ev.exitCode;
    }
  }
  return { exitCode, stdout };
}

async function names(
  list: AsyncIterable<{ name?: string; id: string }>
): Promise<string[]> {
  const out: string[] = [];
  for await (const info of list) {
    out.push(info.id);
  }
  return out.toSorted();
}

let api: FakeBlaxel;
let home: string;
let cwd: string | undefined;

beforeAll(() => {
  // No ambient Blaxel login: nothing in the environment, no `bl login` file.
  home = mkdtempSync(join(tmpdir(), "sbox-blaxel-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  // `@blaxel/core` also reads `.env` and `blaxel.toml` from the working
  // directory when it is first imported (which happens inside the tests), and
  // prefers them to the process environment. Import it from an empty one.
  try {
    const before = process.cwd();
    process.chdir(home);
    cwd = before;
  } catch {
    // worker threads cannot chdir: the project directory is used as is
  }
  for (const name of [
    "BL_API_KEY",
    "BL_WORKSPACE",
    "BL_CLIENT_CREDENTIALS",
    "BL_API_URL",
    "BL_RUN_URL",
    "BL_ENV",
    "BL_REGION",
  ]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("BL_DISABLE_H2", "1");
  vi.stubEnv("DO_NOT_TRACK", "1");
});

afterAll(() => {
  if (cwd !== undefined) {
    process.chdir(cwd);
  }
  vi.unstubAllEnvs();
  rmSync(home, { force: true, recursive: true });
});

function setup() {
  api = new FakeBlaxel();
  vi.stubGlobal("fetch", api.fetch);
  return {
    a: blaxel({ apiKey: KEYS.a, workspace: WORKSPACES.a }),
    b: blaxel({ apiKey: KEYS.b, workspace: WORKSPACES.b }),
  };
}

afterEach(() => {
  // Let nothing wait on a gate after its test.
  for (const g of api?.gates.values() ?? []) {
    g.open();
  }
  vi.unstubAllGlobals();
});

/** Create → exec → files → ports → list → connect → destroy, as one provider. */
async function lifecycle(
  provider: ReturnType<typeof blaxel>,
  who: Who,
  n: number
): Promise<void> {
  const name = `${who}-box-${n}`;
  const h = await as(who, () => provider.create(spec(name, who), ctx()));
  const [ran] = await Promise.all([
    as(who, () => output(h.exec(`echo ${who}${n}`, {}, ctx()))),
    as(who, () =>
      h.writeFile(`/tmp/${who}.txt`, enc.encode(`secret of ${who}`), ctx())
    ),
  ]);
  expect(ran).toEqual({ exitCode: 0, stdout: `${who}/${name}: ${who}${n}\n` });
  const [file, listed, port, preview, answer, again] = await Promise.all([
    as(who, () => h.readFile(`/tmp/${who}.txt`, ctx())),
    as(who, () => names(provider.list!({ metadata: { owner: who } }, ctx()))),
    as(who, () => h.exposePort!(3000, { private: true }, ctx())),
    as(who, () => h.listPorts!(ctx())),
    as(who, () => h.proxyFetch!(8080, "/whoami", undefined, ctx())),
    as(who, () => provider.connect(name, ctx())),
  ]);
  expect(new TextDecoder().decode(file)).toBe(`secret of ${who}`);
  expect(listed.every((id) => id.startsWith(`${who}-`))).toBe(true);
  expect(listed).toContain(name);
  expect(port.auth).toMatchObject({ token: `tok-${who}`, type: "query" });
  expect(preview.length).toBeLessThanOrEqual(1);
  expect(await answer.text()).toBe(`${who}/${name} port 8080 /whoami`);
  expect(again.id).toBe(name);
  const [dir, info, procs] = await Promise.all([
    as(who, () => again.listDir!("/tmp", ctx())),
    as(who, () => again.stat!(`/tmp/${who}.txt`, ctx())),
    as(who, () => again.listProcesses!(ctx())),
    as(who, () => again.mkdir!(`/tmp/${who}-dir`, true, ctx())),
  ]);
  expect(dir.map((e) => e.name)).toContain(`${who}.txt`);
  expect(info.type).toBe("file");
  expect(procs).toEqual([]);
  await as(who, () => again.remove!(`/tmp/${who}.txt`, false, ctx()));
  await as(who, () => h.destroy(ctx()));
}

describe("blaxel: credentials stay with their provider (real @blaxel/core)", () => {
  it("sequential interleave: A, B, A, B, A each use their own key", async () => {
    const p = setup();
    const order = ["a", "b", "a", "b", "a"] as const;
    for (const [i, who] of order.entries()) {
      const name = `${who}-seq-${i}`;
      await as(who, () => p[who].create(spec(name, who), ctx()));
      const listed = await as(who, () => names(p[who].list!(undefined, ctx())));
      expect(listed.every((id) => id.startsWith(`${who}-`))).toBe(true);
      expect(await as(who, () => p[who].verify!(ctx()))).toEqual({
        account: WORKSPACES[who],
      });
    }
    expect(describeCrossings(api.crossings())).toEqual([]);
    expect(api.count("a", "control")).toBeGreaterThanOrEqual(9);
    expect(api.count("b", "control")).toBeGreaterThanOrEqual(6);
  });

  it("concurrent interleaved calls with overlapping awaits never cross", async () => {
    const p = setup();
    await Promise.all([
      ...[1, 2, 3, 4].map((n) => lifecycle(p.a, "a", n)),
      ...[1, 2, 3, 4].map((n) => lifecycle(p.b, "b", n)),
      ...["a", "b", "a", "b", "a", "b"].map((who) =>
        as(who as Who, () => names(p[who as Who].list!(undefined, ctx())))
      ),
    ]);
    expect(describeCrossings(api.crossings())).toEqual([]);
    // Every call path was exercised by both providers, on both planes.
    for (const who of ["a", "b"] as const) {
      expect(api.count(who, "control")).toBeGreaterThan(30);
      expect(api.count(who, "data")).toBeGreaterThanOrEqual(20);
    }
    // Everything was destroyed with the right key, so both accounts are empty.
    expect(api.store.a.size).toBe(0);
    expect(api.store.b.size).toBe(0);
  }, 30_000);

  it("an open exec stream and a background process keep their key while the other provider works", async () => {
    const p = setup();
    const h = await as("a", () => p.a.create(spec("a-long", "a"), ctx()));
    // A: a streamed exec held open, and a background process whose exit the
    // SDK follows with a log stream, then repeated `/wait` polls.
    const open = as("a", () => output(h.exec("hold stream", {}, ctx())));
    const background = await as("a", () =>
      h.spawn!("hold background", {}, ctx())
    );
    const followed = as("a", () => output(background));

    // B first appears now, and is busy while A's requests are outstanding.
    const hb = await as("b", () => p.b.create(spec("b-busy", "b"), ctx()));
    await Promise.all([
      as("b", () => output(hb.exec("echo hi", {}, ctx()))),
      as("b", () => names(p.b.list!(undefined, ctx()))),
      as("b", () => hb.writeFile("/tmp/b.txt", enc.encode("b"), ctx())),
    ]);
    // Wait until A's follower has polled again after B's activity.
    const waits = () => api.log.filter((e) => e.url.includes("/wait")).length;
    const waitsBefore = waits();
    await vi.waitFor(() => expect(waits()).toBeGreaterThan(waitsBefore), {
      interval: 50,
      timeout: 10_000,
    });
    await as("b", () => hb.destroy(ctx()));

    api.gate("stream").open();
    api.gate("background").open();
    expect(await open).toEqual({ exitCode: 0, stdout: "holding\n" });
    expect((await followed).exitCode).toBe(0);
    // A's handle, created before B existed, still acts as A.
    expect(
      await as("a", () => output(h.exec("echo after", {}, ctx())))
    ).toEqual({
      exitCode: 0,
      stdout: "a/a-long: after\n",
    });
    await as("a", () => h.destroy(ctx()));

    expect(describeCrossings(api.crossings())).toEqual([]);
    expect(
      api.log
        .filter((e) => e.url.includes("/wait"))
        .every((e) => e.caller === "a")
    ).toBe(true);
  }, 30_000);

  it("template builds use each provider's key; the signed upload carries none", async () => {
    const p = setup();
    const build = (who: Who) =>
      as(who, () =>
        p[who].templates!.build(
          {
            cacheKey: `key-${who}`,
            name: `${who}-tpl`,
            source: { image: "node:22-slim" },
          },
          { onEvent() {} },
          ctx()
        )
      );
    const [ta, tb] = await Promise.all([build("a"), build("b")]);
    expect(ta.name).toBe("a-tpl");
    expect(tb.name).toBe("b-tpl");
    expect(api.store.a.get("a-tpl")?.model.metadata.labels).toMatchObject({
      "sbox-template-cache-key": "key-a",
    });
    expect(api.store.b.has("a-tpl")).toBe(false);
    const uploads = api.log.filter((e) => e.plane === "upload");
    expect(uploads).toHaveLength(2);
    expect(uploads.every((e) => e.auth === null && e.workspace === null)).toBe(
      true
    );
    expect(describeCrossings(api.crossings())).toEqual([]);
  }, 30_000);

  it("never configures @blaxel/core process-wide, and unowned call paths fail closed", async () => {
    const p = setup();
    const mod = await import("@blaxel/core");
    const before = JSON.stringify(mod.settings.config);
    const ha = await as("a", () => p.a.create(spec("a-raw", "a"), ctx()));
    await as("b", () => p.b.create(spec("b-raw", "b"), ctx()));
    await as("a", () => output(ha.exec("echo x", {}, ctx())));

    // Nothing was written to the SDK's global configuration…
    expect(JSON.stringify(mod.settings.config)).toBe(before);
    // …so the process still has no Blaxel identity of its own.
    expect(() => mod.settings.headers).toThrow(/credentials|workspace/i);

    // Sub-APIs of the raw handle that only the SDK's process-wide client can
    // serve are refused: nothing is sent, with anyone's key.
    const sent = api.log.length;
    const refused: (() => Promise<unknown>)[] = [
      () => ha.raw.previews.list(),
      () => ha.raw.snapshots.list(),
      () => ha.raw.sessions.list(),
      () => ha.raw.delete(),
      () => ha.raw.fork("a-copy"),
      () => ha.raw.archive(),
    ];
    for (const call of refused) {
      await expect(as("a", call)).rejects.toMatchObject({
        code: "NotSupported",
      });
    }
    expect(api.log.slice(sent)).toEqual([]);
    expect(api.store.a.has("a-raw")).toBe(true);
    // The data-plane sub-APIs of the raw handle are bound to A.
    await as("a", () => ha.raw.fs.ls("/"));
    expect(describeCrossings(api.crossings())).toEqual([]);
  });

  it("a process-wide SDK login changes nothing for providers that hold a key", async () => {
    const p = setup();
    const mod = await import("@blaxel/core");
    const ha = await as("a", () => p.a.create(spec("a-amb", "a"), ctx()));
    const hb = await as("b", () => p.b.create(spec("b-amb", "b"), ctx()));
    const settings = mod.settings as unknown as {
      config: unknown;
      credentials: unknown;
    };
    const config = settings.config;
    try {
      // The application itself logs the SDK in as A (the adapter never does).
      mod.initialize({ apiKey: KEYS.a, workspace: WORKSPACES.a });
      const sent = api.log.length;
      // Raw control-plane members stay refused, for B and for A alike: the
      // SDK reads that login when it sends, so "it matches right now" is not
      // a guarantee the adapter can give.
      const refused: (() => Promise<unknown>)[] = [
        () => as("b", () => hb.raw.previews.list()),
        () => as("b", () => hb.raw.delete()),
        () => as("a", () => ha.raw.previews.list()),
        () => as("a", () => ha.raw.delete()),
      ];
      for (const call of refused) {
        await expect(call()).rejects.toMatchObject({ code: "NotSupported" });
      }
      expect(api.log.slice(sent)).toEqual([]);
      expect(api.store.a.has("a-amb")).toBe(true);
      expect(api.store.b.has("b-amb")).toBe(true);
      // B's own calls still carry B's key while the process is logged in as A.
      await as("b", () => output(hb.exec("echo b", {}, ctx())));
      await as("b", () => names(p.b.list!(undefined, ctx())));
      await as("b", () => hb.destroy(ctx()));
      expect(describeCrossings(api.crossings())).toEqual([]);
    } finally {
      // Log the SDK out again: back to "no credentials in this process".
      settings.config = config;
      settings.credentials = null;
    }
    expect(() => mod.settings.headers).toThrow(/credentials|workspace/i);
  });

  it("keeps the key out of a logged or serialized raw handle", async () => {
    const p = setup();
    const h: DriverHandle<unknown> = await as("a", () =>
      p.a.create(spec("a-log", "a"), ctx())
    );
    const info = await as("a", () => h.getInfo(ctx()));
    for (const value of [h.raw, info.raw, info]) {
      expect(JSON.stringify(value)).not.toContain(KEYS.a);
      expect(inspect(value, { depth: 8 })).not.toContain(KEYS.a);
    }
  });

  it("refuses a workspace without a key instead of touching the global login", async () => {
    setup();
    const mod = await import("@blaxel/core");
    const before = JSON.stringify(mod.settings.config);
    const p = blaxel({ workspace: "ws-a" });
    await expect(p.verify!(ctx())).rejects.toMatchObject({
      code: "Unauthorized",
    });
    await expect(
      blaxel({ apiKey: KEYS.a }).verify!(ctx())
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(JSON.stringify(mod.settings.config)).toBe(before);
    expect(api.log).toEqual([]);
  });
});
