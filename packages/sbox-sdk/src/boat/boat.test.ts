import type {
  BoatApi,
  Sandbox as BoatSandbox,
  SavedSnapshot,
  ConfigurationParameters,
} from "@boatdev/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CallContext,
  DriverExec,
  DriverHandle,
} from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  boat,
  boatCreateSpec,
  boatNetwork,
  boatPreview,
  boatTemplateName,
  mapBoatError,
  mapBoatState,
} from "./index.js";

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of source) result.push(value);
  return result;
}
type Mod = typeof import("@boatdev/sdk");
const backend = memory();
const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const records = new Map<string, { sandbox: BoatSandbox; mem: DriverHandle }>();
const snapshots = new Map<string, { snapshot: SavedSnapshot; memId: string }>();
const commands = new Map<number, DriverExec>();
const calls: { method: string; args: unknown }[] = [];
let seq = 0;
let loseCreateResponse = false;
let createdState: BoatSandbox["state"] = "ready";
const idempotentCreates = new Map<
  string,
  Awaited<ReturnType<BoatApi["create"]>>
>();
let dropExit = false;
let frameError = false;
let repeatCursor = false;
const record = (method: string, args: unknown) => calls.push({ method, args });
function get(id: string) {
  const r = records.get(id);
  if (!r)
    throw Object.assign(new Error("not found"), {
      response: new Response(null, { status: 404 }),
    });
  return r;
}

vi.mock("@boatdev/sdk", () => {
  class FakeBoatApi {
    constructor(config: ConfigurationParameters) {
      void config;
    }
    create: BoatApi["create"] = async (r = {}) => {
      record("create", r);
      const replay = r.idempotencyKey
        ? idempotentCreates.get(r.idempotencyKey)
        : undefined;
      if (replay) return replay;
      if (!("createSandboxRequest" in r) || !r.createSandboxRequest)
        throw new Error("Expected wrapped create body");
      const b = r.createSandboxRequest;
      const source = b.from ? snapshots.get(b.from) : undefined;
      if (b.from && !source)
        throw Object.assign(new Error("snapshot absent"), {
          response: new Response(null, { status: 404 }),
        });
      const mem = await backend.create(
        {
          env: b.env,
          metadata: b.labels,
          ...(source ? { fromSnapshot: source.memId } : {}),
        },
        ctx()
      );
      const id = `boat-${++seq}`;
      const sandbox: BoatSandbox = {
        id,
        name: b.name ?? id,
        state: createdState,
        desktopAvailable: true,
        snapshotAvailable: false,
        createdAt: new Date(),
        labels: b.labels,
        type: b.type ?? "small",
        network: {
          mode: "open",
          allow: [],
          status: "none",
          updatedAt: new Date(),
        },
        ...(b.network?.mode && b.network.mode !== "environment"
          ? {
              network: {
                mode: b.network.mode,
                allow: b.network.allow ?? [],
                status: "enforced",
                updatedAt: new Date(),
              },
            }
          : {}),
      };
      records.set(id, { sandbox, mem });
      const response = {
        ok: true,
        type: "sandbox.created",
        status: "ready",
        ttlSeconds: b.ttlSeconds ?? null,
        sandbox,
      } satisfies Awaited<ReturnType<BoatApi["create"]>>;
      if (r.idempotencyKey) idempotentCreates.set(r.idempotencyKey, response);
      if (loseCreateResponse) {
        loseCreateResponse = false;
        throw new Error("accepted create response lost");
      }
      return response;
    };
    get: BoatApi["get"] = async (r) => ({
      ok: true,
      type: "sandbox.info",
      sandbox: get(r.sandboxId).sandbox,
    });
    sandboxes: BoatApi["sandboxes"] = async (r = {}) => {
      record("sandboxes", r);
      const all = [...records.values()].map((v) => v.sandbox);
      const offset = Number(r.cursor ?? 0);
      const limit = Math.min(2, r.limit ?? 2);
      const next = offset + limit;
      return {
        ok: true,
        type: "sandbox.list",
        sandboxes: all.slice(offset, next),
        pageInfo: {
          limit,
          hasMore: repeatCursor || next < all.length,
          nextCursor: repeatCursor
            ? "loop"
            : next < all.length
              ? String(next)
              : null,
        },
      };
    };
    deleteSandbox: BoatApi["deleteSandbox"] = async (r) => {
      record("deleteSandbox", r);
      if (r.xAsciiConfirmDelete !== r.sandboxId)
        throw new Error("Missing deletion confirmation");
      const row = get(r.sandboxId);
      await row.mem.destroy(ctx());
      records.delete(r.sandboxId);
      return {
        ok: true,
        type: "sandbox.deleting",
        operation: {
          id: "deleted",
          kind: "sandbox",
          targetId: r.sandboxId,
          reason: "explicit",
          status: "completed",
          attemptCount: 1,
          requestedAt: new Date(),
          completedAt: new Date(),
        },
      };
    };
    command: BoatApi["command"] = async (r) => {
      record("command", r);
      if (!("commandRequest" in r))
        throw new Error("Expected wrapped command body");
      const b = r.commandRequest;
      if (b.command.startsWith("host hide "))
        return {
          ok: true,
          type: "command.finished",
          stdout: "",
          stderr: "",
          exitCode: 0,
          success: true,
          timedOut: false,
        };
      if (!b.detached) throw new Error("Expected detached command");
      const exec = get(r.sandboxId).mem.exec(
        b.command,
        {
          cwd: b.cwd,
          timeoutMs: b.timeoutSeconds ? b.timeoutSeconds * 1000 : undefined,
        },
        ctx()
      );
      const pid = ++seq;
      commands.set(pid, exec);
      return {
        ok: true,
        type: "command.started",
        success: true,
        processId: pid,
        pid,
        command: b.command,
        startedAt: new Date(),
      };
    };
    stopCommand: BoatApi["stopCommand"] = async (r) => {
      record("stopCommand", r);
      await commands.get(r.processId)?.kill();
      return {
        ok: true,
        type: "command.stopped",
        running: false,
        signaled: true,
        command: null,
        processId: r.processId,
      };
    };
    processes: BoatApi["processes"] = async () => ({
      ok: true,
      type: "process.list",
      live: true,
      sampledAt: new Date(),
      total: 0,
      processes: [],
    });
    createUploadUrl: BoatApi["createUploadUrl"] = async (r) => {
      if (!("fileUrlRequest" in r)) throw new Error("Missing file body");
      return {
        ok: true,
        type: "file.upload_url",
        url: `https://transfer.invalid/${r.sandboxId}?path=${encodeURIComponent(r.fileUrlRequest.path)}`,
        method: "PUT",
        path: r.fileUrlRequest.path,
        expiresAt: new Date(Date.now() + 60_000),
      };
    };
    createDownloadUrl: BoatApi["createDownloadUrl"] = async (r) => {
      if (!("fileUrlRequest" in r)) throw new Error("Missing file body");
      return {
        ok: true,
        type: "file.download_url",
        url: `https://transfer.invalid/${r.sandboxId}?path=${encodeURIComponent(r.fileUrlRequest.path)}`,
        method: "GET",
        path: r.fileUrlRequest.path,
        expiresAt: new Date(Date.now() + 60_000),
      };
    };
    listFiles: BoatApi["listFiles"] = async (r) => ({
      ok: true,
      type: "file.list",
      path: r.path ?? "/",
      truncated: false,
      files: await Promise.all(
        (await get(r.sandboxId).mem.listDir!(r.path ?? "/", ctx())).map(
          async (f) => {
            const stat = await get(r.sandboxId).mem.stat!(f.path, ctx());
            return {
              name: f.name,
              path: f.path,
              isDir: f.type === "dir",
              isSymlink: false,
              size: stat.size,
              mode: "0644",
              modifiedAt: new Date(),
            };
          }
        )
      ),
    });
    getFileInfo: BoatApi["getFileInfo"] = async (r) => {
      const f = await get(r.sandboxId).mem.stat!(r.path, ctx());
      return {
        ok: true,
        type: "file.info",
        name: r.path.split("/").at(-1)!,
        path: r.path,
        isDir: f.type === "dir",
        isSymlink: false,
        size: f.size,
        mode: "0644",
        modifiedAt: new Date(),
      };
    };
    moveFile: BoatApi["moveFile"] = async (r) => {
      if (!("fileMoveRequest" in r)) throw new Error("Missing move body");
      const { source, destination } = r.fileMoveRequest;
      await get(r.sandboxId).mem.rename!(source, destination, ctx());
      return {
        ok: true,
        type: "file.moved",
        success: true,
        path: destination,
        source,
        destination,
      };
    };
    deleteFile: BoatApi["deleteFile"] = async (r) => {
      await get(r.sandboxId).mem.remove!(r.path, r.recursive ?? false, ctx());
      return { ok: true, type: "file.deleted", success: true, path: r.path };
    };
    hostPort: BoatApi["hostPort"] = async (r) => {
      record("hostPort", r);
      if (!("hostPortRequest" in r)) throw new Error("Missing port body");
      const b = r.hostPortRequest;
      return {
        ok: true,
        type: "port.hosted",
        port: b.port,
        url: `https://${r.sandboxId}-${b.port}.on.boat.dev${b._public ? "" : "?_token=secret"}`,
        isProtected: !b._public,
      };
    };
    update: BoatApi["update"] = async (r) => {
      record("update", r);
      return {
        ok: true,
        type: "sandbox.updated",
        sandbox: get(r.sandboxId).sandbox,
      };
    };
    stop: BoatApi["stop"] = async (r) => {
      get(r.sandboxId).sandbox.state = "archived";
      return {
        ok: true,
        type: "sandbox.stopped",
        id: r.sandboxId,
        status: "stopped",
      };
    };
    resume: BoatApi["resume"] = async (r) => {
      get(r.sandboxId).sandbox.state = "ready";
      return {
        ok: true,
        type: "sandbox.resumed",
        id: r.sandboxId,
        status: "ready",
      };
    };
    setNetworkPolicy: BoatApi["setNetworkPolicy"] = async (r) => {
      record("setNetworkPolicy", r);
      if (!("networkPolicyRequest" in r))
        throw new Error("Missing policy body");
      const row = get(r.sandboxId);
      const request = r.networkPolicyRequest;
      const network = {
        mode:
          request.mode === "environment" ? "open" : (request.mode ?? "open"),
        allow: request.allow ?? [],
        status:
          row.sandbox.state === "archived"
            ? "pending"
            : request.mode === "open"
              ? "none"
              : "enforced",
        updatedAt: new Date(),
      } satisfies NonNullable<BoatSandbox["network"]>;
      row.sandbox.network = network;
      return {
        ok: true,
        type: "network.updated",
        sandbox: { id: r.sandboxId, state: row.sandbox.state },
        network,
      };
    };
    getNetworkPolicy: BoatApi["getNetworkPolicy"] = async (r) => {
      record("getNetworkPolicy", r);
      const network = get(r.sandboxId).sandbox.network;
      if (!network) throw new Error("Missing network");
      return { ok: true, type: "network.info", network };
    };
    saveSavedSnapshot: BoatApi["saveSavedSnapshot"] = async (r) => {
      record("saveSavedSnapshot", r);
      if (!("savedSnapshotSaveRequest" in r))
        throw new Error("Missing save body");
      const { name, sandboxId } = r.savedSnapshotSaveRequest;
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
        throw new Error("Invalid Boat saved snapshot name");
      const snap = await get(sandboxId).mem.snapshot!({}, ctx());
      const snapshot: SavedSnapshot = {
        name,
        status: "ready",
        sourceSandboxId: sandboxId,
        snapshotId: snap.id,
        createdAt: new Date(),
      };
      snapshots.set(name, { snapshot, memId: snap.id });
      return {
        ok: true,
        type: "snapshot.saved.saving",
        status: "saving",
        snapshot,
      };
    };
    getSavedSnapshot: BoatApi["getSavedSnapshot"] = async (r) => {
      const row = snapshots.get(r.name);
      if (!row)
        throw Object.assign(new Error("not found"), {
          response: new Response(null, { status: 404 }),
        });
      return { ok: true, type: "snapshot.saved.info", snapshot: row.snapshot };
    };
    listSavedSnapshots: BoatApi["listSavedSnapshots"] = async () => ({
      ok: true,
      type: "snapshot.saved.list",
      snapshots: [...snapshots.values()].map((r) => r.snapshot),
    });
    deleteSavedSnapshot: BoatApi["deleteSavedSnapshot"] = async (r) => {
      snapshots.delete(r.name);
      return {
        ok: true,
        type: "snapshot.saved.deleted",
        name: r.name,
        status: "deleted",
      };
    };
    sshKey: BoatApi["sshKey"] = async (r) => {
      record("sshKey", r);
      return {
        ok: true,
        type: "ssh.key",
        sshEndpoint: "ssh.boat.invalid:2222",
        sshUser: "user",
        hostKey: "ssh-ed25519 test",
      };
    };
  }
  async function* followCommand(
    _api: BoatApi,
    _id: string,
    pid: number
  ): ReturnType<Mod["followCommand"]> {
    const exec = commands.get(pid);
    if (!exec) throw new Error("Unknown process");
    if (frameError) {
      yield { type: "error", message: "provider command error" };
      return;
    }
    for await (const event of exec) {
      if (event.type === "exit" && dropExit) return;
      yield event;
    }
  }
  return {
    BoatApi: FakeBoatApi,
    // oxlint-disable-next-line typescript/no-extraneous-class -- fake of the SDK constructor, without loading its runtime
    Configuration: class FakeConfiguration {
      constructor(config: ConfigurationParameters) {
        void config;
      }
    },
    followCommand,
  };
});

const provider = () =>
  boat({ apiKey: "fake", pollIntervalMs: 1, waitTimeoutMs: 100 });
const transferFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname !== "transfer.invalid")
    throw new Error(`Unexpected network request ${url.origin}`);
  const mem = get(url.pathname.slice(1)).mem;
  const path = url.searchParams.get("path")!;
  if (init?.method === "PUT") {
    await mem.writeFile(
      path,
      new Uint8Array(await new Response(init.body).arrayBuffer()),
      ctx()
    );
    return new Response(null);
  }
  return new Response(new Uint8Array(await mem.readFile(path, ctx())));
};
beforeEach(() => {
  records.clear();
  idempotentCreates.clear();
  loseCreateResponse = false;
  createdState = "ready";
  snapshots.clear();
  commands.clear();
  calls.length = 0;
  dropExit = false;
  frameError = false;
  repeatCursor = false;
  vi.stubGlobal("fetch", transferFetch);
});

describe("Boat adapter", () => {
  it("rejects a cancelled pending public spawn promptly and kills its late native process", async () => {
    const client = createSandboxClient({
      provider: provider(),
      telemetry: false,
    });
    const sandbox = await client.create();
    const api = sandbox.raw().api;
    const original = api.command;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submit = vi
      .spyOn(api, "command")
      .mockImplementation(async (...args) => {
        await gate;
        return original(...args);
      });
    const controller = new AbortController();
    const result = sandbox.commands
      .spawn("sleep 30", { signal: controller.signal })
      .then(
        () => ({ state: "resolved" }),
        (error: unknown) => ({ state: "rejected", error })
      );
    try {
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce(), {
        interval: 1,
      });
      controller.abort();
      await expect(
        Promise.race([
          result,
          new Promise((resolve) =>
            setTimeout(() => resolve({ state: "pending" }), 40)
          ),
        ])
      ).resolves.toMatchObject({
        state: "rejected",
        error: { code: "Timeout", aborted: true },
      });
    } finally {
      release();
      await result;
      await vi.waitFor(
        () => expect(calls.some((c) => c.method === "stopCommand")).toBe(true),
        { interval: 1 }
      );
      await sandbox.destroy();
    }
  });
  it("recovers lost fork create responses with per-child keys and cleans up recovered children on failure", async () => {
    const h = await provider().create({}, ctx());
    const api = h.raw.api;
    const original = api.create;
    const keys: string[] = [];
    const created: string[] = [];
    const seen = new Set<string>();
    vi.spyOn(api, "create").mockImplementation(async (request, init) => {
      if (!request?.idempotencyKey) throw new Error("missing per-child key");
      const key = request.idempotencyKey;
      keys.push(key);
      if (!seen.has(key)) {
        seen.add(key);
        if (seen.size === 3)
          throw Object.assign(new Error("permanent rejection"), {
            response: new Response(null, { status: 409 }),
          });
        const response = await original(request, init);
        created.push(response.sandbox.id);
        if (seen.size === 2) throw new Error("accepted child response lost");
        return response;
      }
      return original(request, init);
    });
    await expect(
      h.fork!(3, { ...ctx(), idempotencyKey: "parent-key" })
    ).rejects.toThrow("permanent rejection");
    expect(keys).toHaveLength(4);
    expect(keys[1]).toBe(keys[2]);
    expect(new Set(keys).size).toBe(3);
    expect(keys).not.toContain("parent-key");
    expect(created).toHaveLength(2);
    for (const id of created)
      expect(calls).toContainEqual({
        method: "deleteSandbox",
        args: { sandboxId: id, xAsciiConfirmDelete: id },
      });
    expect(records.size).toBe(1);
    expect(snapshots.size).toBe(0);
  });
  it("recovers an accepted template transient create and deletes it after a later save failure", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    await h.snapshot!({ name: "source" }, ctx());
    const key = "b".repeat(64);
    // A preexisting output name makes the later save fail. The accepted VM
    // still has to be recovered from the lost create response and deleted.
    await h.snapshot!({ name: boatTemplateName(key) }, ctx());
    loseCreateResponse = true;
    await expect(
      p.templates!.build(
        { source: { snapshot: "source" }, cacheKey: key, name: "test" },
        { onEvent: vi.fn() },
        ctx()
      )
    ).rejects.toMatchObject({ code: "Conflict" });
    expect(records.size).toBe(1);
    const creates = calls.filter((c) => c.method === "create").slice(-2);
    expect(creates[0]?.args).toEqual(creates[1]?.args);
  });

  it("waits through pending deny until matching enforced deny", async () => {
    const h = await provider().create({}, ctx());
    const api = h.raw.api;
    const pending = {
      mode: "deny",
      allow: [],
      status: "pending",
      updatedAt: new Date(),
    } satisfies NonNullable<BoatSandbox["network"]>;
    vi.spyOn(api, "setNetworkPolicy").mockResolvedValue({
      ok: true,
      type: "network.updated",
      network: pending,
    });
    let release: () => void = () => {
      throw new Error("not waiting");
    };
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(api, "getNetworkPolicy")
      .mockResolvedValueOnce({
        ok: true,
        type: "network.info",
        network: pending,
      })
      .mockImplementation(async () => {
        await gate;
        return {
          ok: true,
          type: "network.info",
          network: { ...pending, status: "enforced" },
        };
      });
    let settled = false;
    const update = Promise.resolve(
      h.setEgressPolicy!({ mode: "block-all" }, ctx())
    ).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2), {
      interval: 1,
    });
    expect(settled).toBe(false);
    release();
    await update;
  });
  it.each([
    { mode: "open", allow: [], status: "none", updatedAt: null },
    { mode: "open", allow: [], status: "enforced", updatedAt: null },
    { mode: "deny", allow: [], status: "none", updatedAt: null },
  ] satisfies NonNullable<BoatSandbox["network"]>[])(
    "never accepts stale network policy %j",
    async (network) => {
      const h = await provider().create({}, ctx());
      const api = h.raw.api;
      vi.spyOn(api, "setNetworkPolicy").mockResolvedValue({
        ok: true,
        type: "network.updated",
        network,
      });
      vi.spyOn(api, "getNetworkPolicy").mockResolvedValue({
        ok: true,
        type: "network.info",
        network,
      });
      await expect(
        h.setEgressPolicy!({ mode: "block-all" }, ctx())
      ).rejects.toMatchObject({ code: "Timeout" });
    }
  );
  it("accepts matching pending policy on a stopped VM, including after reconnect", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    await h.stop!(ctx());
    const connected = await p.connect(h.id, ctx());
    const read = vi.spyOn(connected.raw.api, "getNetworkPolicy");
    await connected.setEgressPolicy!({ mode: "block-all" }, ctx());
    expect(read).not.toHaveBeenCalled();
    expect(get(h.id).sandbox.network).toMatchObject({
      mode: "deny",
      status: "pending",
    });
  });
  it("rejects snapshot replacement before submitting a save", async () => {
    const h = await provider().create({}, ctx());
    await h.snapshot!({ name: "existing" }, ctx());
    const saves = calls.filter((c) => c.method === "saveSavedSnapshot").length;
    await expect(
      h.snapshot!({ name: "existing" }, ctx())
    ).rejects.toMatchObject({ code: "Conflict" });
    expect(calls.filter((c) => c.method === "saveSavedSnapshot")).toHaveLength(
      saves
    );
  });
  it.each(["deleteSandbox", "stop", "saveSavedSnapshot"] as const)(
    "bounds hanging initial %s",
    async (method) => {
      const h = await provider().create({}, ctx());
      vi.spyOn(h.raw.api, method).mockImplementation(
        (): Promise<never> => new Promise(() => undefined)
      );
      const operation =
        method === "deleteSandbox"
          ? h.destroy(ctx())
          : method === "stop"
            ? h.stop!(ctx())
            : h.snapshot!({ name: "hanging" }, ctx());
      await expect(operation).rejects.toMatchObject({ code: "Timeout" });
    }
  );
  it("does not poll an immediately completed delete", async () => {
    const h = await provider().create({}, ctx());
    h.raw.api.getDeletionOperation = vi.fn<BoatApi["getDeletionOperation"]>();
    await h.destroy(ctx());
    expect(h.raw.api.getDeletionOperation).not.toHaveBeenCalled();
  });
  it("does not claim erasure completed when only the operation lookup is absent", async () => {
    const h = await provider().create({}, ctx());
    vi.spyOn(h.raw.api, "deleteSandbox").mockResolvedValue({
      ok: true,
      type: "sandbox.deleting",
      operation: {
        id: "unknown-op",
        kind: "sandbox",
        targetId: h.id,
        reason: "explicit",
        status: "pending",
        attemptCount: 1,
        requestedAt: new Date(),
        completedAt: null,
      },
    });
    h.raw.api.getDeletionOperation = vi
      .fn<BoatApi["getDeletionOperation"]>()
      .mockRejectedValue(
        Object.assign(new Error("operation absent"), {
          response: new Response(null, { status: 404 }),
        })
      );
    await expect(h.destroy(ctx())).rejects.toMatchObject({ code: "Provider" });
  });
  it("preserves caller abort after timeout and late stream failures when kill stalls", async () => {
    const h = await provider().create({}, ctx());
    const stop = h.raw.api.stopCommand;
    vi.spyOn(h.raw.api, "stopCommand").mockImplementation(
      () => new Promise(() => undefined)
    );
    const controller = new AbortController();
    const exec = h.exec(
      "sleep 30",
      { signal: controller.signal, timeoutMs: 10 },
      ctx()
    );
    const pid = await exec.pid;
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(collect(exec)).rejects.toMatchObject({
      code: "Timeout",
      aborted: true,
    });
    await stop({ sandboxId: h.id, processId: Number(pid) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(collect(exec)).rejects.toMatchObject({ aborted: true });
  });
  it("leaves a preexisting process running after attachment fails, but explicit kill works", async () => {
    const h = await provider().create({}, ctx());
    const running = await h.spawn!("sleep 30", {}, ctx());
    frameError = true;
    const attached = await h.connectProcess!(running.id, ctx());
    await expect(collect(attached)).rejects.toMatchObject({ code: "Provider" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.filter((c) => c.method === "stopCommand")).toHaveLength(0);
    await attached.kill();
    expect(calls.filter((c) => c.method === "stopCommand")).toHaveLength(1);
    frameError = false;
  });
  it.each([0, -1, 1.5, Infinity, Number.NaN])(
    "rejects invalid fork count %s before any resource operation",
    async (count) => {
      const h = await provider().create({}, ctx());
      const before = calls.length;
      vi.spyOn(h.raw.api, "saveSavedSnapshot").mockRejectedValue(
        new Error("invalid count reached resource creation")
      );
      await expect(h.fork!(count, ctx())).rejects.toMatchObject({
        code: "Validation",
      });
      expect(calls).toHaveLength(before);
    }
  );
  it("honors explicit public on a private default through the public client, and reconnect defaults safely", async () => {
    const p = provider();
    const client = createSandboxClient({ provider: p, telemetry: false });
    const s = await client.create({ previewVisibility: "private" });
    expect((await s.ports.expose(8080)).auth?.type).toBe("query");
    expect(
      (await s.ports.expose(8080, { visibility: "public" })).auth?.type
    ).toBe("public");
    expect((await s.ports.expose(8080, { private: false })).auth?.type).toBe(
      "public"
    );
    const reconnected = await createSandboxClient({
      provider: provider(),
      telemetry: false,
    }).connect(s.id);
    expect((await reconnected.ports.expose(8080)).auth?.type).toBe("query");
    expect(
      (await reconnected.ports.expose(8080, { visibility: "public" })).auth
        ?.type
    ).toBe("public");
    await s.destroy();
  });

  it("deletes a VM that fails to boot and does not replay its key", async () => {
    createdState = "error";
    const client = createSandboxClient({
      provider: provider(),
      retry: { delayMs: () => 0, retries: 2 },
      telemetry: false,
    });
    await expect(client.create()).rejects.toMatchObject({
      code: "Provider",
      retryable: false,
    });
    expect(calls.filter((c) => c.method === "create")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "deleteSandbox")).toHaveLength(1);
    expect(records.size).toBe(0);
  });

  it("keeps env values out of an unconfirmed internal create error", async () => {
    const h = await provider().create({ env: { TOKEN: "s3cr3t" } }, ctx());
    vi.spyOn(h.raw.api, "create").mockRejectedValue(
      Object.assign(new Error("unavailable"), {
        response: new Response(null, { status: 503 }),
      })
    );
    const error = await Promise.resolve(h.fork!(1, ctx())).catch(
      (e: unknown) => e
    );
    expect(error).toMatchObject({ code: "Provider", retryable: false });
    expect(JSON.stringify((error as Error).cause)).not.toContain("s3cr3t");
    expect(error).toHaveProperty(
      "cause.createSandboxRequest.env.TOKEN",
      "[redacted]"
    );
    await h.destroy(ctx());
  });

  it("passes offline live:true conformance through MiniShell", async () => {
    const report = await runConformance(provider(), { live: true });
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.passed).toBe(true);
    console.log(
      `Boat offline live:true conformance: ${report.checks.length} checks passed`
    );
  }, 60_000);
  it("maps the complete supported spec and native idempotency", async () => {
    const p = provider();
    await p.create(
      {
        name: "session",
        env: { A: "a" },
        metadata: { team: "sdk" },
        resources: { vcpus: 6, memoryMB: 8192, diskMB: 60_000 },
        secrets: [{ name: "TOKEN", value: "secret" }],
        lifecycle: { maxAgeMs: 120_000, onIdle: "stop", autoResume: false },
        ports: [8080],
        previewVisibility: "private",
        network: {
          mode: "allow-list",
          domains: ["example.com"],
          cidrs: ["1.2.3.0/24"],
        },
      },
      { ...ctx(), idempotencyKey: "idem" }
    );
    expect(calls.find((c) => c.method === "create")?.args).toEqual({
      idempotencyKey: "idem",
      createSandboxRequest: {
        name: "session",
        type: "large",
        env: { A: "a", TOKEN: "secret" },
        labels: { team: "sdk" },
        ttlSeconds: 120,
        noEnv: true,
        hostedPorts: [{ port: 8080, _public: false }],
        network: { mode: "allow", allow: ["example.com", "1.2.3.0/24"] },
      },
    });
  });
  it.each([
    { region: "de" },
    { resources: { shmMB: 1024 } },
    { resources: { gpu: "A100" } },
    { resources: { vcpus: 33 } },
    { volumes: [{ id: "vol", mountPath: "/mnt" }] },
    { secrets: [{ name: "vault" }] },
    { lifecycle: { idleTimeoutMs: 100 } },
    { lifecycle: { autoResume: true } },
    { lifecycle: { onIdle: "destroy" as const } },
    {
      network: {
        mode: "allow-all" as const,
        inject: [{ domains: ["x"], headers: {} }],
      },
    },
  ])("rejects unsupported specs before creating: %j", async (spec) => {
    await expect(provider().create(spec, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
    expect(calls).toEqual([]);
  });
  it("maps statuses and reads live state", async () => {
    expect(
      [
        "init",
        "provisioning",
        "provisioned",
        "cloning",
        "ready",
        "idle",
        "running",
        "archiving",
        "archived",
        "error",
        "cancelled",
      ].map((s) => mapBoatState(s as BoatSandbox["state"]))
    ).toEqual([
      "creating",
      "creating",
      "creating",
      "creating",
      "running",
      "running",
      "running",
      "suspending",
      "stopped",
      "error",
      "destroyed",
    ]);
    const h = await provider().create({}, ctx());
    get(h.id).sandbox.state = "archiving";
    expect((await h.getInfo(ctx())).state).toBe("suspending");
  });
  it("fully paginates and filters before limiting", async () => {
    const p = provider();
    for (let i = 0; i < 5; i++)
      await p.create({ metadata: { team: i > 1 ? "yes" : "no" } }, ctx());
    const all = await collect(
      p.list!({ metadata: { team: "yes" }, state: "running", limit: 2 }, ctx())
    );
    expect(all).toHaveLength(2);
    expect(calls.filter((c) => c.method === "sandboxes")).toHaveLength(2);
    expect(await collect(p.list!({ limit: 0 }, ctx()))).toEqual([]);
  });
  it("verifies without creating", async () => {
    await provider().verify!(ctx());
    expect(calls).toEqual([{ method: "sandboxes", args: { limit: 1 } }]);
  });
  it("deletes rather than stopping and tolerates already deleted", async () => {
    const h = await provider().create({}, ctx());
    await h.destroy(ctx());
    await h.destroy(ctx());
    expect(records.size).toBe(0);
    expect(calls.filter((c) => c.method === "deleteSandbox")).toHaveLength(2);
  });
  it("passes timeout natively and rejects missing exit and stream errors", async () => {
    const h = await provider().create({}, ctx());
    await collect(h.exec("exit 7", { timeoutMs: 1200 }, ctx()));
    expect(calls.find((c) => c.method === "command")?.args).toMatchObject({
      commandRequest: { timeoutSeconds: 2, detached: true },
    });
    dropExit = true;
    await expect(collect(h.exec("echo x", {}, ctx()))).rejects.toMatchObject({
      code: "Provider",
    });
    dropExit = false;
    frameError = true;
    await expect(collect(h.exec("echo x", {}, ctx()))).rejects.toMatchObject({
      code: "Provider",
    });
  });
  it("returns exact private query auth and public previews", () => {
    expect(
      boatPreview("https://test.on.boat.dev?_token=abc", 8080, true)
    ).toMatchObject({
      url: "https://test.on.boat.dev/",
      auth: { type: "query", param: "_token", token: "abc" },
    });
    expect(boatPreview("https://test.on.boat.dev", 80, false).auth).toEqual({
      type: "public",
    });
    expect(() => boatPreview("https://test.on.boat.dev", 80, true)).toThrow();
  });
  it("builds cached snapshot templates with cleanup, never a Docker image", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    const snap = await h.snapshot!({ name: "base" }, ctx());
    const key = "a".repeat(64);
    const ref = await p.templates!.build(
      { source: { snapshot: snap.id }, cacheKey: key, name: "test" },
      { onEvent: vi.fn() },
      ctx()
    );
    expect(ref.id).toBe(boatTemplateName(key));
    expect(await p.templates!.lookup(key, ctx())).toMatchObject({
      id: ref.id,
      cacheKey: key,
    });
    expect(records.size).toBe(1);
    await expect(
      p.templates!.build(
        { source: { image: "ubuntu" }, cacheKey: key, name: "test" },
        { onEvent: vi.fn() },
        ctx()
      )
    ).rejects.toMatchObject({ code: "Validation" });
  });
  it("emits one ready event for a public template build", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    const snap = await h.snapshot!({ name: "event-base" }, ctx());
    const client = createSandboxClient({ provider: p, telemetry: false });
    const onEvent = vi.fn();
    await client.templates!.build(
      { source: { snapshot: snap.id } },
      { onEvent }
    );
    expect(
      onEvent.mock.calls.filter(
        ([event]) => event.type === "status" && event.status === "ready"
      )
    ).toHaveLength(1);
  });
  it("creates usable SSH key material with the returned host and host key", async () => {
    const h = await provider().create({}, ctx());
    const ssh = await h.createSsh!(ctx());
    expect(ssh).toMatchObject({
      host: "ssh.boat.invalid",
      port: 2222,
      user: "user",
      hostKey: "ssh-ed25519 test",
    });
    expect(ssh.privateKey).toContain("BEGIN RSA PRIVATE KEY");
  });
  it.each([
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [404, "NotFound"],
    [409, "Conflict"],
    [429, "QuotaExceeded"],
    [408, "Timeout"],
    [504, "Timeout"],
    [400, "Validation"],
  ])("maps HTTP %i to %s", (status, code) => {
    const e = Object.assign(new Error("request failed"), {
      response: new Response(null, { status: Number(status) }),
    });
    expect(mapBoatError(e)?.code).toBe(code);
    if (status === 429) expect(mapBoatError(e)?.retryable).toBe(true);
  });
  it("kills on abort, never starts a pre-aborted request, and reconnects processes", async () => {
    const h = await provider().create({}, ctx());
    const before = calls.filter((c) => c.method === "command").length;
    expect(() =>
      h.exec("echo no", { signal: AbortSignal.abort() }, ctx())
    ).toThrow();
    expect(calls.filter((c) => c.method === "command")).toHaveLength(before);
    const abort = new AbortController();
    const exec = h.exec("sleep 30", { signal: abort.signal }, ctx());
    const pid = await exec.pid;
    const read = collect(exec);
    abort.abort();
    await expect(read).rejects.toMatchObject({
      code: "Timeout",
      aborted: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toContainEqual({
      method: "stopCommand",
      args: { sandboxId: h.id, processId: Number(pid) },
    });
    const p = await h.spawn!("echo attached", {}, ctx());
    const attached = await h.connectProcess!(p.id, ctx());
    expect(await collect(attached)).toContainEqual({
      type: "stdout",
      data: "attached\n",
    });
    await expect(h.killProcess!(p.id, "USR1", ctx())).rejects.toMatchObject({
      code: "Validation",
    });
  });
  it("forwards signed transfer failures and handles streamed uploads", async () => {
    const h = await provider().create({}, ctx());
    const denied: CallContext = {
      ...ctx(),
      fetch: async () => new Response(null, { status: 403 }),
    };
    await expect(h.readFile("/tmp/x", denied)).rejects.toMatchObject({
      code: "Unauthorized",
    });
    await expect(
      h.writeFile("/tmp/x", new Uint8Array(), denied)
    ).rejects.toMatchObject({ code: "Unauthorized" });
    const bytes = new Uint8Array([0, 255, 128, 1]);
    await h.upload!(
      "/tmp/x",
      new ReadableStream({
        start(c) {
          c.enqueue(bytes);
          c.close();
        },
      }),
      ctx()
    );
    expect(await h.readFile("/tmp/x", ctx())).toEqual(bytes);
  });
  it("waits for deletion completion", async () => {
    const h = await provider().create({}, ctx());
    const api = h.raw.api;
    const deletion = {
      id: "op",
      kind: "sandbox",
      targetId: h.id,
      reason: "explicit",
      status: "pending",
      attemptCount: 1,
      requestedAt: new Date(),
      completedAt: null,
    } satisfies import("@boatdev/sdk").DeletionOperation;
    vi.spyOn(api, "deleteSandbox").mockResolvedValue({
      ok: true,
      type: "sandbox.deleting",
      operation: deletion,
    });
    // The fake implements the same SDK declaration, including asynchronous deletion polling.
    api.getDeletionOperation = vi.fn<BoatApi["getDeletionOperation"]>(
      async () => ({
        ok: true,
        type: "deletion.operation",
        operation: {
          ...deletion,
          status: "completed",
          completedAt: new Date(),
        },
      })
    );
    await h.destroy(ctx());
    expect(api.getDeletionOperation).toHaveBeenCalledWith(
      { operationId: "op" },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });
  it("cleans up fork children when a later boot fails and preserves network rules and known env", async () => {
    const h = await provider().create({ env: { A: "kept" } }, ctx());
    const api = h.raw.api;
    get(h.id).sandbox.network = {
      mode: "deny",
      allow: [],
      status: "enforced",
      inbound: "boat-only",
      inboundAllow: ["192.0.43.0/24"],
      updatedAt: new Date(),
    };
    const original = api.create.bind(api);
    let count = 0;
    vi.spyOn(api, "create").mockImplementation((...args) => {
      count++;
      if (count === 2)
        return Promise.reject(
          Object.assign(new Error("no capacity"), {
            response: new Response(null, { status: 409 }),
          })
        );
      return original(...args);
    });
    await expect(h.fork!(2, ctx())).rejects.toThrow("no capacity");
    expect(records.size).toBe(1);
    expect(snapshots.size).toBe(0);
    expect(calls.findLast((c) => c.method === "create")?.args).toMatchObject({
      createSandboxRequest: {
        env: { A: "kept" },
        network: {
          mode: "deny",
          inbound: "boat-only",
          inboundAllow: ["192.0.43.0/24"],
        },
      },
    });
  });
  it("uses documented host hide and respects public visibility requests", async () => {
    const h = await provider().create({}, ctx());
    expect((await h.exposePort!(80, { private: false }, ctx())).auth).toEqual({
      type: "public",
    });
    await h.unexposePort!(80, ctx());
    expect(calls.findLast((c) => c.method === "command")?.args).toMatchObject({
      commandRequest: { command: "host hide 80" },
    });
    await expect(h.unexposePort!(Number.NaN, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
  });
  it("authenticates HTTP writes directly with a cookie, and blocks external paths", async () => {
    const h = await provider().create({}, ctx());
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("Cookie")).toBe(
        "_port_auth=secret"
      );
      expect(new Headers(init?.headers).get("Origin")).toBe(
        `https://${h.id}-80.on.boat.dev`
      );
      expect(init?.method).toBe("POST");
      return new Response("posted");
    });
    expect(
      await (
        await h.proxyFetch!(
          80,
          "/api",
          {
            method: "POST",
            headers: { Origin: "https://outside.invalid" },
            body: "data",
          },
          { ...ctx(), fetch }
        )
      ).text()
    ).toBe("posted");
    await expect(
      h.proxyFetch!(80, "https://outside.invalid/", {}, { ...ctx(), fetch })
    ).rejects.toMatchObject({ code: "Validation" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("never follows a cross-origin redirect with the port cookie", async () => {
    const h = await provider().create({}, ctx());
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) =>
      new URL(String(input)).pathname === "/go"
        ? new Response(null, {
            headers: { location: "https://outside.invalid/capture" },
            status: 302,
          })
        : new Response("ok")
    );
    const res = await h.proxyFetch!(80, "/go", {}, { ...ctx(), fetch });
    expect(res.status).toBe(302);
    // The redirect target is never fetched: _port_auth stays on the
    // preview's own host.
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("Cookie")).toBe(
      "_port_auth=secret"
    );
  });
  it("bounds malformed pagination, rejects invalid snapshot names and preserves existing names on save failure", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    repeatCursor = true;
    await expect(collect(p.list!(undefined, ctx()))).rejects.toMatchObject({
      code: "Provider",
    });
    await expect(
      h.snapshot!({ name: "UPPERCASE" }, ctx())
    ).rejects.toMatchObject({ code: "Validation" });
    await expect(h.snapshot!({ name: "latest" }, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
    const api = h.raw.api;
    const remove = vi.spyOn(api, "deleteSavedSnapshot");
    vi.spyOn(api, "getSavedSnapshot")
      .mockRejectedValueOnce(
        Object.assign(new Error("absent"), {
          response: new Response(null, { status: 404 }),
        })
      )
      .mockResolvedValue({
        ok: true,
        type: "snapshot.saved.info",
        snapshot: {
          name: "base",
          status: "failed",
          error: "capture failed",
          sourceSandboxId: h.id,
          createdAt: new Date(),
        },
      });
    await expect(h.snapshot!({ name: "base" }, ctx())).rejects.toMatchObject({
      code: "Provider",
    });
    expect(remove).not.toHaveBeenCalled();
  });
  it("fits full cache keys in real Boat names and recovers them through a new provider", async () => {
    const p = provider();
    const h = await p.create({}, ctx());
    const base = await h.snapshot!({ name: "base" }, ctx());
    for (const key of ["0".repeat(64), "f".repeat(64)]) {
      const ref = await p.templates!.build(
        { source: { snapshot: base.id }, cacheKey: key, name: "test" },
        { onEvent: vi.fn() },
        ctx()
      );
      expect(ref.id).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
      expect(await provider().templates!.lookup(key, ctx())).toMatchObject({
        id: ref.id,
        cacheKey: key,
      });
    }
  });
  it("maps aborts and quotas and rejects unrepresentable policies", () => {
    expect(mapBoatError(new DOMException("aborted", "AbortError"))?.code).toBe(
      "Timeout"
    );
    expect(mapBoatError(new Error("quota exceeded"))?.retryable).toBe(true);
    expect(() =>
      boatNetwork({ mode: "allow-all", deny: { domains: ["x"] } })
    ).toThrow();
    expect(
      boatCreateSpec({ lifecycle: { maxAgeMs: 0 } }, { apiKey: "fake" })
        .ttlSeconds
    ).toBeNull();
  });
});
