/** Real SDK entities + schemas over a MiniShell-backed HTTP fixture. No vendor API calls. */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";

import type {
  Sandbox,
  ExecView,
  ShortSnapshotView,
  CreateSandboxConfig,
} from "@buddy-works/sandbox-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SandboxError } from "../adapter/index.js";
import type {
  DriverHandle,
  DriverExec,
  CallContext,
  ResolvedSandboxSpec,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import { COMMAND_PROGRAM, commandRequest, userCommand } from "./command.js";
import type { CommandInput } from "./command.js";
import {
  buddy,
  toBuddyConfig,
  mapBuddyState,
  mapBuddyError,
  encodeMetadata,
  decodeMetadata,
} from "./index.js";

// Keep actual SDK private classes and validators. Mock only the SDK entry points
// to spy on fully typed real calls; their HTTP transport is the fixture below.
vi.mock("@buddy-works/sandbox-sdk", async (original) => {
  const actual = await original<typeof import("@buddy-works/sandbox-sdk")>();
  const create = actual.Sandbox.create.bind(actual.Sandbox);
  actual.Sandbox.create = vi.fn<typeof actual.Sandbox.create>(create);
  return actual;
});

type Data = Sandbox["data"];
const backend = memory();
const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
interface Box {
  data: Data;
  mem: DriverHandle;
}
interface Execution {
  data: ExecView;
  lines: string[];
  run: DriverExec;
  done: Promise<void>;
}
interface Snap {
  data: ShortSnapshotView;
  memId: string;
  parent: DriverHandle;
}
const boxes = new Map<string, Box>();
const executions = new Map<string, Execution>();
const snapshots = new Map<string, Snap>();
const requests: { method: string; url: URL; body: unknown }[] = [];
let seq = 0;
let nextFailure: { status: number; message: string } | undefined;
const provider = () =>
  buddy({
    token: "test-token",
    workspace: "acme",
    project: "demo",
    region: "EU",
    apiUrl: "https://buddy.test",
    previewAuth: { username: "sbox", password: "secret" },
  });
const json = (data: unknown, status = 200) => Response.json(data, { status });

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected JSON object");
  return Object.fromEntries(Object.entries(value));
}
function endpointType(
  value: unknown
): NonNullable<Data["endpoints"]>[number]["type"] {
  if (value === "HTTP" || value === "TCP" || value === "TLS" || value === "SSH")
    return value;
  throw new Error("Invalid endpoint type");
}
function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected string");
  return value;
}
function commandInput(command: string): CommandInput {
  const encoded = command.split(" ").at(-1)?.replaceAll("'", "");
  if (!encoded) throw new Error("Missing framed input");
  const raw = parseObject(
    JSON.parse(Buffer.from(encoded, "base64").toString())
  );
  return {
    command: string(raw.command),
    stdin: string(raw.stdin),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.timeoutMs === "number" ? { timeoutMs: raw.timeoutMs } : {}),
    ...(raw.env
      ? {
          env: Object.fromEntries(
            Object.entries(parseObject(raw.env)).map(([k, v]) => [k, string(v)])
          ),
        }
      : {}),
  };
}

const transport: typeof fetch = async (input, init) => {
  const url = new URL(
    typeof input === "string" ? input : input instanceof URL ? input : input.url
  );
  if (url.hostname !== "buddy.test")
    throw new Error(`Unexpected network request: ${url}`);
  const method = init?.method ?? "GET";
  const body =
    typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
  requests.push({ method, url, body });
  expect(new Headers(init?.headers).get("Authorization")).toBe(
    "Bearer test-token"
  );
  if (nextFailure) {
    const error = nextFailure;
    nextFailure = undefined;
    return json({ errors: [{ message: error.message }] }, error.status);
  }
  try {
    const path = url.pathname.split("/").map(decodeURIComponent);
    if (path[3] === "identifiers") {
      const match = [...boxes.values()].find(
        (b) => b.data.identifier === url.searchParams.get("sandbox")
      );
      return match
        ? json({ sandbox_id: match.data.id })
        : json({ message: "not found" }, 404);
    }
    expect(path.slice(1, 4)).toEqual(["workspaces", "acme", "sandboxes"]);
    const id = path[4];
    if (!id && method === "GET")
      return json({
        sandboxes: [...boxes.values()].map((b) => ({
          id: b.data.id,
          identifier: b.data.identifier,
          name: b.data.name,
          status: b.data.status,
        })),
      });
    if (!id && method === "POST") {
      const raw = parseObject(body);
      if ([...boxes.values()].some((b) => b.data.identifier === raw.identifier))
        return json({ message: "identifier already exists" }, 409);
      const config: CreateSandboxConfig = raw; // validates through actual SDK request schema before reaching here
      const source =
        typeof raw.source_sandbox_id === "string"
          ? boxes.get(raw.source_sandbox_id)
          : undefined;
      const snap =
        typeof raw.snapshot_id === "string"
          ? snapshots.get(raw.snapshot_id)
          : undefined;
      const mem = source
        ? (await source.mem.fork!(1, ctx))[0]!
        : snap
          ? await backend.create(
              {
                fromSnapshot: snap.memId,
                env: Object.fromEntries(
                  (config.variables ?? []).map((v) => [v.key, v.value ?? ""])
                ),
              },
              ctx
            )
          : await backend.create(
              {
                env: Object.fromEntries(
                  (config.variables ?? []).map((v) => [v.key, v.value ?? ""])
                ),
              },
              ctx
            );
      await mem.mkdir!("/buddy", true, ctx);
      const data: Data = {
        ...config,
        id: `sb-${++seq}`,
        status: "RUNNING",
        setup_status: "SUCCESS",
      };
      boxes.set(data.id!, { data, mem });
      return json(data);
    }
    if (id === "snapshots") {
      if (method === "GET")
        return json({ snapshots: [...snapshots.values()].map((s) => s.data) });
      if (method === "DELETE") {
        snapshots.delete(path[5]!);
        return new Response(null, { status: 204 });
      }
    }
    const box = id ? boxes.get(id) : undefined;
    if (!box) return json({ message: "not found" }, 404);
    if (path.length === 5) {
      if (method === "GET") return json(box.data);
      if (method === "DELETE") {
        // Buddy snapshots outlive the parent. Retain the in-memory snapshot store.
        if (![...snapshots.values()].some((s) => s.parent === box.mem))
          await box.mem.destroy(ctx);
        boxes.delete(id!);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const raw = parseObject(body);
        const endpoints = Array.isArray(raw.endpoints)
          ? raw.endpoints.map((item) => ({
              ...parseObject(item),
              name: string(parseObject(item).name),
              endpoint: string(parseObject(item).endpoint),
              type: endpointType(parseObject(item).type),
              endpoint_url: `https://${parseObject(item).name}.buddy.test`,
            }))
          : box.data.endpoints;
        box.data = { ...box.data, ...raw, endpoints };
        return json(box.data);
      }
    }
    if (path[5] === "start" || path[5] === "stop") {
      box.data = {
        ...box.data,
        status: path[5] === "start" ? "RUNNING" : "STOPPED",
      };
      return json(box.data);
    }
    if (path[5] === "snapshots") {
      if (method === "POST") {
        const ref = await box.mem.snapshot!(
          { name: string(parseObject(body).name ?? "snapshot") },
          ctx
        );
        const data: ShortSnapshotView = {
          id: `snap-${++seq}`,
          name: string(parseObject(body).name ?? "snapshot"),
          status: "CREATED",
        };
        snapshots.set(data.id!, { data, memId: ref.id, parent: box.mem });
        return json(data);
      }
      if (method === "GET")
        return path[6]
          ? json(snapshots.get(path[6])?.data)
          : json({ snapshots: [...snapshots.values()].map((s) => s.data) });
      if (method === "DELETE") {
        snapshots.delete(path[6]!);
        return new Response(null, { status: 204 });
      }
    }
    if (path[5] === "exec") {
      const command = string(parseObject(body).command);
      let exit_code = 0,
        stderr = "",
        stdout = "";
      for await (const event of box.mem.exec(command, {}, ctx)) {
        if (event.type === "exit") exit_code = event.exitCode;
        else if (event.type === "stdout") stdout += event.data;
        else stderr += event.data;
      }
      return json({ stdout, stderr, exit_code });
    }
    if (path[5] === "execs") {
      if (!path[6] && method === "POST") {
        const command = string(parseObject(body).command),
          options = commandInput(command);
        const run = box.mem.exec(
          options.command,
          {
            cwd: options.cwd ?? "/buddy",
            env: options.env,
            stdin: Buffer.from(options.stdin, "base64"),
            timeoutMs: options.timeoutMs,
          },
          ctx
        );
        const data: ExecView = {
          execution_id: `exec-${++seq}`,
          status: "INPROGRESS",
          command,
        };
        const lines: string[] = [];
        const execution: Execution = {
          data,
          lines,
          run,
          done: Promise.resolve(),
        };
        executions.set(data.execution_id!, execution);
        execution.done = (async () => {
          try {
            for await (const event of run) {
              if (event.type === "exit") {
                data.status = event.exitCode === 0 ? "SUCCESSFUL" : "FAILED";
                data.exit_code = event.exitCode;
              } else
                lines.push(
                  JSON.stringify({
                    type: event.type,
                    data: Buffer.from(event.data).toString("base64"),
                  })
                );
            }
          } catch (error) {
            data.status = "FAILED";
            data.exit_code = 137;
            if (error instanceof SandboxError && error.code === "Timeout")
              data.failure_reason = "TIMEOUT";
          }
        })();
        return json(data);
      }
      if (!path[6]) return json([...executions.values()].map((e) => e.data));
      const exec = executions.get(path[6]);
      if (!exec) return json({ message: "not found" }, 404);
      if (method === "DELETE") {
        await exec.run.kill();
        await exec.done;
        return new Response(null, { status: 204 });
      }
      if (path[7] === "log") {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        const limit = Number(url.searchParams.get("limit") ?? 1000);
        const lines = exec.lines.slice(offset, offset + limit);
        return json({ lines, next_offset: offset + lines.length });
      }
      // Simulate long-poll completion, as the real status endpoint does.
      if (
        Number(url.searchParams.get("wait")) > 0 &&
        exec.data.status === "INPROGRESS"
      )
        await exec.done;
      return json(exec.data);
    }
    if (path[5] === "content") {
      const upload = path[6] === "upload";
      const remote = `/${path.slice(upload ? 7 : 6).join("/")}`;
      if (upload) {
        if (!(body instanceof FormData))
          throw new Error("Expected multipart upload");
        const file = body.get("file");
        if (!(file instanceof Blob)) throw new Error("Expected Blob");
        await box.mem.writeFile(
          remote,
          new Uint8Array(await file.arrayBuffer()),
          ctx
        );
        return json({
          name: remote.split("/").at(-1),
          path: remote,
          type: "FILE",
          size: file.size,
        });
      }
      if (method === "POST") {
        if (await exists(box.mem, remote))
          return json({ message: "already exists" }, 409);
        await box.mem.mkdir!(remote, false, ctx);
        return json({
          type: "DIR",
          path: remote,
          name: remote.split("/").at(-1),
        });
      }
      if (method === "DELETE") {
        await box.mem.remove!(remote, true, ctx);
        return new Response(null, { status: 204 });
      }
      const list = await box.mem.listDir!(remote, ctx);
      return json({
        contents: await Promise.all(
          list.map(async (f) => ({
            ...f,
            type: f.type === "dir" ? "DIR" : "FILE",
            size: (await box.mem.stat!(f.path, ctx)).size,
          }))
        ),
      });
    }
    if (path[5] === "download") {
      const data = await box.mem.readFile(`/${path.slice(6).join("/")}`, ctx);
      return new Response(Buffer.from(data), {
        headers: { "Content-Type": "application/octet-stream" },
      });
    }
    throw new Error(`Unhandled ${method} ${url.pathname}`);
  } catch (error) {
    if (error instanceof SandboxError)
      return json(
        { message: error.message },
        error.code === "NotFound" ? 404 : 400
      );
    throw error;
  }
};
async function collectAsync<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}
async function exists(handle: DriverHandle, path: string) {
  try {
    await handle.stat!(path, ctx);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  boxes.clear();
  executions.clear();
  snapshots.clear();
  requests.length = 0;
  nextFailure = undefined;
  // The SDK's default transport is an HTTP/2 session pool that really connects
  // to apiUrl before falling back to fetch. DNS/connect failures against
  // buddy.test intermittently outlived the 5 s test timeout on slow CI runners,
  // leaving requests in flight that leaked fixture state into the next test.
  // BUDDY_HTTP2=0 keeps every call on the stubbed fetch.
  vi.stubEnv("BUDDY_HTTP2", "0");
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const [major, minor] = process.versions.node.split(".").map(Number);
const sdkSupported =
  major === 20 ? minor! >= 19 : major === 22 ? minor! >= 12 : major! > 22;
describe.skipIf(!sdkSupported)(
  "Buddy real SDK over MiniShell transport",
  () => {
    it("passes the complete live:true conformance offline", async () => {
      const report = await runConformance(provider(), {
        live: true,
        onCheck: (check) => {
          if (!check.ok) console.error(check);
        },
      });
      expect(report.checks.filter((check) => !check.ok)).toEqual([]);
      expect(report.passed).toBe(true);
      expect(report.checks.length).toBeGreaterThan(30);
    }, 60_000);
    it("cleans up a VM when readiness fails after allocation", async () => {
      const { Sandbox } = await import("@buddy-works/sandbox-sdk");
      const waiting = vi
        .spyOn(Sandbox.prototype, "waitUntilRunning")
        .mockRejectedValueOnce(new Error("boot failed"));
      try {
        await expect(provider().create({}, ctx)).rejects.toThrow("boot failed");
      } finally {
        waiting.mockRestore();
      }
      expect(boxes.size).toBe(0);
      expect(requests.at(-1)?.method).toBe("DELETE");
    });
    it("cancels a job if its log stream fails or is malformed", async () => {
      const { Command } = await import("@buddy-works/sandbox-sdk");
      const logs = vi
        .spyOn(Command.prototype, "logs")
        .mockImplementation(async function* logs() {
          yield "not a frame";
        });
      try {
        const client = createSandboxClient({
          provider: provider(),
          telemetry: false,
        });
        const sandbox = await client.create();
        await expect(sandbox.commands.run("sleep 30")).rejects.toThrow(
          "invalid output frame"
        );
        // Cancellation is still draining when the queue reports the failure.
        await Promise.all([...executions.values()].map((exec) => exec.done));
        expect(
          [...executions.values()].every(
            (exec) => exec.data.status !== "INPROGRESS"
          )
        ).toBe(true);
      } finally {
        logs.mockRestore();
      }
    });
    it("decodes split UTF-8 bytes without mixing stdout and stderr", async () => {
      const { Command } = await import("@buddy-works/sandbox-sdk");
      const logs = vi
        .spyOn(Command.prototype, "logs")
        .mockImplementation(async function* logs() {
          const bytes = Buffer.from("你好");
          yield JSON.stringify({
            type: "stdout",
            data: bytes.subarray(0, 2).toString("base64"),
          });
          yield JSON.stringify({
            type: "stderr",
            data: Buffer.from("err").toString("base64"),
          });
          yield JSON.stringify({
            type: "stdout",
            data: bytes.subarray(2).toString("base64"),
          });
        });
      try {
        const client = createSandboxClient({
          provider: provider(),
          telemetry: false,
        });
        const sandbox = await client.create();
        expect(await sandbox.commands.run("true")).toEqual({
          durationMs: expect.any(Number),
          stdout: "你好",
          stderr: "err",
          exitCode: 0,
        });
      } finally {
        logs.mockRestore();
      }
    });
    it("keeps a private sandbox private after reconnect", async () => {
      const client = createSandboxClient({
        provider: provider(),
        telemetry: false,
      });
      const sandbox = await client.create({ previewVisibility: "private" });
      const reconnected = await client.connect(sandbox.id);
      expect((await reconnected.ports!.expose(3000)).auth?.type).toBe("header");
    });
    it("does not replace endpoints when unknown credentials would be lost", async () => {
      const handle = await provider().create({}, ctx);
      const record = boxes.get(handle.id)!;
      record.data = {
        ...record.data,
        endpoints: [
          {
            name: "someone-else",
            type: "HTTP",
            endpoint: "8080",
            http: { auth_type: "BASIC", login: "other" },
          },
        ],
      };
      const before = requests.filter((r) => r.method === "PATCH").length;
      await expect(handle.exposePort!(3000, {}, ctx)).rejects.toThrow(
        "without its credentials"
      );
      expect(requests.filter((r) => r.method === "PATCH")).toHaveLength(before);
    });
    it("rejects directory archive downloads as files", async () => {
      const handle = await provider().create({}, ctx);
      await expect(handle.readFile("/tmp", ctx)).rejects.toThrow(
        "directory archives"
      );
      expect(requests.some((r) => r.url.pathname.includes("/download/"))).toBe(
        false
      );
    });
    it("rejects template settings that disk snapshots cannot persist before allocation", async () => {
      const p = provider();
      for (const defaults of [
        { env: { X: "y" } },
        { resources: { vcpus: 2 } },
        { workdir: "/tmp" },
        { user: "root" },
        { startCmd: "node server.js" },
      ]) {
        await expect(
          p.templates!.build(
            {
              source: { snapshot: "base" },
              name: "test",
              cacheKey: "key",
              ...defaults,
            },
            { onEvent: () => undefined },
            ctx
          )
        ).rejects.toThrow("cannot persist");
      }
      expect(requests).toHaveLength(0);
    });
    it("maps rich specs through real SDK request validation", async () => {
      const client = createSandboxClient({
        provider: provider(),
        telemetry: false,
      });
      const sandbox = await client.create({
        name: "rich",
        template: "ubuntu:22.04",
        region: "EU",
        env: { FOO: "x" },
        metadata: { team: "a b", unicode: "你好" },
        resources: { vcpus: 2, memoryMB: 3000, diskMB: 51_200 },
        lifecycle: { idleTimeoutMs: 1201, onIdle: "stop", autoResume: true },
        secrets: [{ name: "key", envVar: "KEY", value: "hidden" }],
        ports: [3000],
        previewVisibility: "private",
        network: { mode: "allow-all" },
      });
      const request = requests.find(
        (r) => r.method === "POST" && r.url.pathname.endsWith("sandboxes")
      );
      expect(request?.body).toMatchObject({
        identifier: "rich",
        os: "ubuntu:22.04",
        resources: "2x4",
        timeout: 2,
        variables: [
          { key: "FOO", value: "x" },
          { key: "KEY", value: "hidden", encrypted: true },
        ],
        endpoints: [
          {
            endpoint: "localhost:3000",
            http: { auth_type: "BASIC", login: "sbox", password: "secret" },
          },
        ],
      });
      expect((await sandbox.getInfo()).metadata).toEqual({
        team: "a b",
        unicode: "你好",
      });
      expect((await sandbox.commands.run("echo $FOO")).stdout).toBe("x\n");
    });
    it("lists the entire collection with live hydration, metadata/state filters and limits", async () => {
      const p = provider();
      for (let i = 0; i < 25; i++)
        await p.create({ metadata: { group: i % 2 ? "odd" : "even" } }, ctx);
      const row = [...boxes.values()][23]!;
      row.data = { ...row.data, status: "STOPPED" };
      const all = await collectAsync(
        p.list!({ metadata: { group: "odd" }, state: "stopped", limit: 1 }, ctx)
      );
      expect(all.map((r) => r.id)).toEqual([row.data.id]);
      expect(await collectAsync(p.list!(undefined, ctx))).toHaveLength(25);
      const before = requests.length;
      expect(await collectAsync(p.list!({ limit: 0 }, ctx))).toEqual([]);
      expect(requests).toHaveLength(before);
      expect(
        requests
          .filter(
            (r) => r.url.pathname.endsWith("sandboxes") && r.method === "GET"
          )
          .every((r) => r.url.searchParams.get("project_name") === "demo")
      ).toBe(true);
      expect(requests.every((r) => !r.url.searchParams.has("page"))).toBe(true);
      // 25 creates over the MiniShell transport outrun the 5 s default on a
      // loaded CI runner.
    }, 30_000);
    it("reads changing state and preserves raw setup status", async () => {
      const p = provider();
      const handle = await p.create({}, ctx);
      const record = boxes.get(handle.id)!;
      record.data = {
        ...record.data,
        status: "RUNNING",
        setup_status: "INPROGRESS",
      };
      const current = await handle.getInfo(ctx);
      expect(current.state).toBe("creating");
      expect(current.raw).toMatchObject({ setup_status: "INPROGRESS" });
      record.data = { ...record.data, status: "STOPPED" };
      expect((await handle.getInfo(ctx)).state).toBe("stopped");
      await handle.destroy(ctx);
      expect(boxes.has(handle.id)).toBe(false);
      expect(requests.at(-1)?.method).toBe("DELETE");
    });
    it("verifies with one authenticated non-creating list and useful API activation errors", async () => {
      const client = createSandboxClient({
        provider: provider(),
        telemetry: false,
      });
      expect(await client.verify()).toMatchObject({
        ok: true,
        account: "acme/demo",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("GET");
      nextFailure = { status: 403, message: "API disabled" };
      const result = await client.verify();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("Unauthorized");
        expect(result.error.message).toContain("Enable the Buddy API");
      }
      expect(requests.every((r) => r.method === "GET")).toBe(true);
    });
    it("uses deterministic identifiers for safe retries and native name convergence", async () => {
      const p = provider();
      const a = await p.create({}, { ...ctx, idempotencyKey: "retry-key" });
      const b = await p.create({}, { ...ctx, idempotencyKey: "retry-key" });
      expect(a.id).toBe(b.id);
      expect(boxes.size).toBe(1);
      const c = await p.getOrCreate!({ name: "named" }, ctx),
        d = await p.getOrCreate!({ name: "named" }, ctx);
      expect(c.id).toBe(d.id);
    });
    it("starts a stopped box found by a retried idempotency key", async () => {
      const p = provider();
      const first = await p.create({}, { ...ctx, idempotencyKey: "stopped" });
      const record = boxes.get(first.id)!;
      record.data = { ...record.data, status: "STOPPED" };
      const retry = await p.create({}, { ...ctx, idempotencyKey: "stopped" });
      expect(retry.id).toBe(first.id);
      expect((await retry.getInfo(ctx)).state).toBe("running");
      expect(boxes.size).toBe(1);
    });
    it("lands size presets on native tiers and keeps the fixed disk valid", async () => {
      const client = createSandboxClient({
        provider: provider(),
        telemetry: false,
      });
      for (const [size, tier] of [
        ["small", "1x2"],
        ["medium", "2x4"],
        ["large", "4x8"],
        ["xlarge", "8x16"],
      ] as const) {
        requests.length = 0;
        const sandbox = await client.create({ size });
        expect(requests.find((r) => r.method === "POST")?.body).toMatchObject({
          resources: tier,
        });
        await sandbox.destroy();
      }
      await expect(
        client.create({ size: "large", resources: { diskMB: 100_000 } })
      ).rejects.toThrow("fixed 50 GiB");
    });
    it("declares the create contract it enforces", () => {
      const flags = provider().flags!;
      expect(flags.idempotency).toBe("exact");
      expect(flags.specSupport).toMatchObject({
        diskMB: "rejected",
        maxAgeMs: "rejected",
        shmMB: "rejected",
        gpu: "rejected",
        vcpus: "approximate",
        memoryMB: "approximate",
        idleTimeoutMs: "approximate",
      });
      expect(flags.limits).toEqual({ idleTimeoutStepMs: 1000 });
    });
    it("skips sandboxes deleted between list and hydration", async () => {
      const { Sandbox } = await import("@buddy-works/sandbox-sdk");
      const handle = await provider().create({}, ctx);
      const rows = vi
        .spyOn(Sandbox, "list")
        .mockResolvedValue([{ id: "ghost" }, { id: handle.id }]);
      try {
        const ids: string[] = [];
        for await (const entry of provider().list!(undefined, ctx))
          ids.push(entry.id);
        expect(ids).toEqual([handle.id]);
      } finally {
        rows.mockRestore();
      }
    });
    it("lists the caller's command, not the framing wrapper", async () => {
      const framed = await commandRequest("echo 'quoted' && sleep 5", {
        env: { A: "b" },
      });
      expect(userCommand(framed)).toBe("echo 'quoted' && sleep 5");
      expect(userCommand("plain command")).toBe("plain command");
      expect(userCommand(undefined)).toBe("");
    });
    it("models previews as public or Basic header auth and preserves unrelated endpoints", async () => {
      const handle = await provider().create({}, ctx),
        record = boxes.get(handle.id)!;
      record.data = {
        ...record.data,
        endpoints: [
          { name: "ssh", type: "SSH", endpoint: "22" },
          {
            name: "buddy",
            type: "HTTP",
            endpoint: "8080",
            endpoint_url: "https://private.test",
            http: { auth_type: "BUDDY" },
          },
        ],
      };
      expect(
        await handle.exposePort!(3000, { private: true }, ctx)
      ).toMatchObject({
        auth: {
          type: "header",
          headers: {
            Authorization: `Basic ${Buffer.from("sbox:secret").toString("base64")}`,
          },
        },
      });
      expect(await handle.exposePort!(3001, {}, ctx)).toMatchObject({
        auth: { type: "public" },
      });
      expect(await handle.listPorts!(ctx)).toHaveLength(2);
      await handle.unexposePort!(3000, ctx);
      expect(record.data.endpoints?.map((ep) => ep.name)).toEqual([
        "ssh",
        "buddy",
        "sbox-3001",
      ]);
    });
    it("round-trips snapshot template builds, cache keys, aliases, deletion and boot", async () => {
      const p = provider(),
        parent = await p.create({}, ctx);
      await parent.writeFile(
        "/tmp/base",
        new TextEncoder().encode("base"),
        ctx
      );
      const source = await parent.snapshot!({}, ctx);
      const client = createSandboxClient({ provider: p, telemetry: false });
      const spec = {
        source: { snapshot: source.id },
        name: "prepared",
      };
      const template = await client.templates!.build(spec);
      expect(await client.templates!.get(template.cacheKey!)).toMatchObject({
        id: template.id,
      });
      expect(await client.templates!.get("prepared")).toMatchObject({
        id: template.id,
      });
      const again = await client.templates!.build(spec);
      expect(again.id).toBe(template.id);
      const child = await client.create({ template });
      expect(await (await child.files.read("/tmp/base")).text()).toBe("base");
      const byId = await client.create({ template: template.id });
      expect(await (await byId.files.read("/tmp/base")).text()).toBe("base");
      const byAlias = await client.create({ template: "prepared" });
      expect(await (await byAlias.files.read("/tmp/base")).text()).toBe("base");
      await byId.destroy();
      await byAlias.destroy();
      await client.templates!.delete(template);
      expect(await client.templates!.get(template.id)).toBeUndefined();
      expect(boxes.size).toBe(2); // temporary builder was destroyed
    });
  }
);

describe("Buddy boundary mapping", () => {
  it.each([
    "STARTING",
    "RESTORING",
    "RUNNING",
    "STOPPING",
    "STOPPED",
    "FAILED",
    undefined,
  ] as const)("maps status %s", (status) => {
    expect(mapBuddyState({ status })).toBe(
      status === "RUNNING"
        ? "running"
        : status === "STOPPING" || status === "STOPPED"
          ? "stopped"
          : status === "FAILED"
            ? "error"
            : status
              ? "creating"
              : "unknown"
    );
  });
  it("maps failed and stale setup truthfully", () => {
    expect(mapBuddyState({ status: "RUNNING", setup_status: "FAILED" })).toBe(
      "error"
    );
    expect(mapBuddyState({ status: "RUNNING", setup_status: "STALE" })).toBe(
      "running"
    );
  });
  it.skipIf(!sdkSupported).each([401, 403, 404, 409, 429, 408, 504, 422, 500])(
    "maps HTTP %s",
    async (status) => {
      const { BuddySDKError } = await import("@buddy-works/sandbox-sdk");
      const mapped = mapBuddyError(
        new BuddySDKError("request failed", { statusCode: status })
      );
      expect(mapped?.code).toBe(
        [401, 403].includes(status)
          ? "Unauthorized"
          : status === 404
            ? "NotFound"
            : status === 409
              ? "Conflict"
              : status === 429
                ? "QuotaExceeded"
                : [408, 504].includes(status)
                  ? "Timeout"
                  : status === 422
                    ? "Validation"
                    : "Provider"
      );
      if (status === 429) expect(mapped?.retryable).toBe(true);
    }
  );
  it.skipIf(!sdkSupported)(
    "maps SDK concurrency, missing identifier and wrapped timeouts",
    async () => {
      const { BuddySDKError } = await import("@buddy-works/sandbox-sdk");
      expect(
        mapBuddyError(
          new BuddySDKError("busy", {
            code: "CONCURRENCY_LIMIT",
            statusCode: 409,
          })
        )?.code
      ).toBe("QuotaExceeded");
      expect(mapBuddyError(new BuddySDKError("Request timeout"))?.code).toBe(
        "Timeout"
      );
      expect(
        mapBuddyError(new BuddySDKError("Sandbox identifier not found"))?.code
      ).toBe("NotFound");
    }
  );
  const unsupported: ResolvedSandboxSpec[] = [
    { template: "alpine" },
    { templateRef: { id: "snap", provider: "elsewhere", raw: null } },
    { resources: { gpu: "A100" } },
    { resources: { shmMB: 1024 } },
    { resources: { diskMB: 1 } },
    { resources: { vcpus: 13 } },
    { resources: { memoryMB: Number.NaN } },
    { region: "AS" },
    { lifecycle: { maxAgeMs: 1000 } },
    { ttlMs: 1000 },
    { lifecycle: { onIdle: "pause" } },
    { lifecycle: { autoResume: false } },
    { network: { mode: "block-all" } },
    {
      network: {
        mode: "allow-all",
        inject: [{ domains: ["x"], headers: { X: "secret" } }],
      },
    },
    { volumes: [{ id: "v", mountPath: "/v" }] },
    { secrets: [{ name: "stored" }] },
    { secrets: [{ name: "x", value: "s", mode: "egress" }] },
    { ports: [65_536] },
    { name: "bad name" },
    { env: { "x;y": "bad" } },
  ];
  it.each(unsupported)(
    "rejects unsupported spec before making calls: %j",
    (spec) => {
      expect(() => toBuddyConfig(spec, { region: "EU" })).toThrow(SandboxError);
      expect(requests).toHaveLength(0);
    }
  );
  it("requires credentials for private previews", () => {
    expect(() =>
      toBuddyConfig({ ports: [3000], previewVisibility: "private" })
    ).toThrow("previewAuth");
  });
  it("preserves arbitrary metadata and ignores malformed or unrelated tags", () => {
    const data = JSON.parse('{"__proto__":"x","a b":"你好=:/"}');
    expect(
      decodeMetadata([...encodeMetadata(data), "human-tag", "sbox:not-json"])
    ).toEqual(data);
  });
});

it("runs the exact framing program on local Node: split streams, Unicode, stdin, cwd/env and real exits", async () => {
  const request = await commandRequest(
    "printf '%s' \"$X\"; cat; printf '你好' >&2; exit 7",
    { env: { X: "a'b $HOME" }, cwd: "/tmp", stdin: new Uint8Array([0, 1, 255]) }
  );
  const input = commandInput(request);
  const result = await runLocal(input);
  expect(result.exitCode).toBe(7);
  expect(Buffer.concat(result.stdout).subarray(0, 9).toString()).toBe(
    "a'b $HOME"
  );
  expect(Buffer.concat(result.stdout).subarray(9)).toEqual(
    Buffer.from([0, 1, 255])
  );
  expect(Buffer.concat(result.stderr).toString()).toBe("你好");
});
it("enforces timeouts inside the VM program and kills child process groups", async () => {
  const result = await runLocal({
    command: "sleep 30",
    stdin: "",
    timeoutMs: 40,
  });
  expect(result.frames.some((frame) => frame.type === "timeout")).toBe(true);
  expect(result.exitCode).toBe(137);
}, 3000);
async function runLocal(input: CommandInput) {
  const child = spawn(process.execPath, [
    "-e",
    COMMAND_PROGRAM,
    Buffer.from(JSON.stringify(input)).toString("base64"),
  ]);
  let error = "",
    output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    error += chunk.toString();
  });
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  expect(error).toBe("");
  const frames = output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => parseObject(JSON.parse(line)));
  return {
    exitCode,
    frames,
    stdout: frames
      .filter((f) => f.type === "stdout")
      .map((f) => Buffer.from(string(f.data), "base64")),
    stderr: frames
      .filter((f) => f.type === "stderr")
      .map((f) => Buffer.from(string(f.data), "base64")),
  };
}
