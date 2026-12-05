/** Typed public SDK facades over the reference provider, which runs MiniShell.
 * No runtime import of Buddy, so this suite also runs on core-supported Node 20.10.
 */
import { Buffer } from "node:buffer";

import type {
  Command,
  CreateSandboxConfig,
  Sandbox,
  ShortSnapshotView,
} from "@buddy-works/sandbox-sdk";
import { expect, it, vi } from "vitest";

import { AsyncQueue, SandboxError } from "../adapter/index.js";
import type { CallContext, DriverHandle } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { memory } from "../memory/index.js";
import { buddy } from "./index.js";

type Data = Sandbox["data"];
const backend = memory();
const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };
const boxes = new Map<string, FakeSandbox>();
const snapshots = new Map<string, { data: ShortSnapshotView; memId: string }>();
let sequence = 0;
const missing = () => new SandboxError("NotFound", "not found");

class FakeCommand {
  readonly id = `command-${++sequence}`;
  readonly data: Command["data"] = {
    execution_id: this.id,
    status: "INPROGRESS",
  };
  readonly queue = new AsyncQueue<string>();
  readonly run: ReturnType<DriverHandle["exec"]>;
  readonly finished: Promise<void>;
  constructor(box: FakeSandbox, options: Parameters<Sandbox["runCommand"]>[0]) {
    expect(options.detached).toBe(true);
    expect(options.output).toBeNull();
    expect(options.runtime).toBe("BASH");
    const encoded = options.command.split(" ").at(-1)?.replaceAll("'", "");
    const parsed: unknown = JSON.parse(
      Buffer.from(encoded ?? "", "base64").toString()
    );
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("command" in parsed) ||
      typeof parsed.command !== "string" ||
      !("stdin" in parsed) ||
      typeof parsed.stdin !== "string"
    )
      throw new Error("Invalid framed command");
    const env: Record<string, string> = {};
    if ("env" in parsed && typeof parsed.env === "object" && parsed.env)
      for (const [key, value] of Object.entries(parsed.env)) {
        if (typeof value !== "string") throw new Error("Invalid env");
        env[key] = value;
      }
    this.data.command = options.command;
    const run = box.mem.exec(
      parsed.command,
      {
        cwd:
          "cwd" in parsed && typeof parsed.cwd === "string"
            ? parsed.cwd
            : "/buddy",
        env,
        stdin: Buffer.from(parsed.stdin, "base64"),
        timeoutMs:
          "timeoutMs" in parsed && typeof parsed.timeoutMs === "number"
            ? parsed.timeoutMs
            : undefined,
      },
      ctx
    );
    this.run = run;
    this.finished = (async () => {
      try {
        for await (const event of run) {
          if (event.type === "exit") {
            this.data.exit_code = event.exitCode;
            this.data.status = "SUCCESSFUL";
          } else
            this.queue.push(
              JSON.stringify({
                type: event.type,
                data: Buffer.from(event.data).toString("base64"),
              })
            );
        }
        this.queue.close();
      } catch (error) {
        this.data.status = "FAILED";
        this.data.exit_code = 137;
        this.queue.fail(error);
      }
    })();
  }
  logs(..._args: Parameters<Command["logs"]>) {
    return this.queue.iterator();
  }
  async wait(..._args: Parameters<Command["wait"]>) {
    await this.finished;
    return this;
  }
  async kill() {
    await this.run.kill();
    await this.finished;
  }
  async output() {
    let text = "";
    for await (const line of this.logs()) text += `${line}\n`;
    return text;
  }
}

function fakeSnapshot(data: ShortSnapshotView) {
  if (!data.id) throw missing();
  return {
    id: data.id,
    data,
    waitUntilReady: async () => undefined,
    delete: async () => {
      snapshots.delete(data.id!);
    },
  };
}
class FakeSandbox {
  readonly initializedId = `sandbox-${++sequence}`;
  readonly commands: FakeCommand[] = [];
  data: Data;
  readonly mem: DriverHandle;
  constructor(mem: DriverHandle, config: CreateSandboxConfig) {
    this.mem = mem;
    this.data = {
      ...config,
      id: this.initializedId,
      status: "RUNNING",
      setup_status: "SUCCESS",
    };
    boxes.set(this.initializedId, this);
  }
  get fs() {
    return {
      uploadFile: async (
        source: Parameters<Sandbox["fs"]["uploadFile"]>[0],
        path: string
      ) => {
        if (typeof source === "string")
          throw new Error("Adapter must upload bytes");
        await this.mem.writeFile(path, source, ctx);
      },
      downloadFile: async (path: string) =>
        Buffer.from(await this.mem.readFile(path, ctx)),
      listFiles: async (path: string) =>
        Promise.all(
          (await this.mem.listDir!(path, ctx)).map(async (file) => ({
            ...file,
            type: file.type === "dir" ? ("DIR" as const) : ("FILE" as const),
            size: BigInt((await this.mem.stat!(file.path, ctx)).size),
          }))
        ),
      createFolder: async (path: string) => {
        try {
          await this.mem.stat!(path, ctx);
          throw new SandboxError("Conflict", "exists");
        } catch (error) {
          if (!(error instanceof SandboxError) || error.code !== "NotFound")
            throw error;
        }
        await this.mem.mkdir!(path, false, ctx);
      },
      deleteFile: async (path: string) => {
        await this.mem.remove!(path, true, ctx);
      },
    } satisfies Pick<
      Sandbox["fs"],
      | "uploadFile"
      | "downloadFile"
      | "listFiles"
      | "createFolder"
      | "deleteFile"
    >;
  }
  async refresh() {
    if (!boxes.has(this.initializedId)) throw missing();
  }
  async destroy() {
    boxes.delete(
      this.initializedId
    ); /* Memory keeps its snapshot store, as Buddy does. */
  }
  async stop() {
    this.data.status = "STOPPED";
  }
  async start() {
    this.data.status = "RUNNING";
  }
  async update(config: Parameters<Sandbox["update"]>[0]) {
    this.data = {
      ...this.data,
      ...config,
      endpoints:
        config.endpoints?.map((ep) => ({
          ...ep,
          endpoint_url: `https://${ep.name}.buddy.test`,
        })) ?? this.data.endpoints,
    };
  }
  async waitUntilReady() {
    /* already ready */
  }
  async waitUntilRunning() {
    /* already running */
  }
  async runCommand(options: Parameters<Sandbox["runCommand"]>[0]) {
    const command = new FakeCommand(this, options);
    this.commands.push(command);
    return command;
  }
  async listCommands() {
    return this.commands;
  }
  async createSnapshot(config: Parameters<Sandbox["createSnapshot"]>[0] = {}) {
    const ref = await this.mem.snapshot!(config, ctx);
    const data: ShortSnapshotView = {
      id: `snapshot-${++sequence}`,
      name: config.name,
      status: "CREATED",
    };
    snapshots.set(data.id!, { data, memId: ref.id });
    return fakeSnapshot(data);
  }
  async listSnapshots() {
    return [...snapshots.values()].map((s) => fakeSnapshot(s.data));
  }
  async deleteSnapshot(id: string) {
    snapshots.delete(id);
  }
  static async create(config: CreateSandboxConfig = {}) {
    const mem = await backend.create(
      {
        env: Object.fromEntries(
          (config.variables ?? []).map((v) => [v.key, v.value ?? ""])
        ),
      },
      ctx
    );
    await mem.mkdir!("/buddy", true, ctx);
    return new FakeSandbox(mem, config);
  }
  static async createFromSnapshot(
    id: string,
    config: Parameters<typeof Sandbox.createFromSnapshot>[1] = {}
  ) {
    const snapshot = snapshots.get(id);
    if (!snapshot) throw missing();
    const mem = await backend.create(
      {
        fromSnapshot: snapshot.memId,
        env: Object.fromEntries(
          (config.variables ?? []).map((v) => [v.key, v.value ?? ""])
        ),
      },
      ctx
    );
    return new FakeSandbox(mem, config);
  }
  static async clone(
    id: string,
    config: Parameters<typeof Sandbox.clone>[1] = {}
  ) {
    const source = await this.getById(id);
    return new FakeSandbox((await source.mem.fork!(1, ctx))[0]!, config);
  }
  static async getById(id: string) {
    const box = boxes.get(id);
    if (!box) throw missing();
    return box;
  }
  static async getByIdentifier(identifier: string) {
    const box = [...boxes.values()].find(
      (b) => b.data.identifier === identifier
    );
    if (!box) throw missing();
    return box;
  }
  static async list() {
    return [...boxes.values()].map((b) => b.data);
  }
  static async listSnapshots() {
    return [...snapshots.values()].map((s) => s.data);
  }
  static async deleteSnapshot(id: string) {
    snapshots.delete(id);
  }
}

// Check the facade's public state/lifecycle fields against actual SDK types.
function checkFacade(
  box: FakeSandbox
): Pick<
  Sandbox,
  | "data"
  | "initializedId"
  | "refresh"
  | "destroy"
  | "stop"
  | "start"
  | "update"
  | "waitUntilReady"
  | "waitUntilRunning"
> {
  return box;
}
vi.mock("@buddy-works/sandbox-sdk", () => ({ Sandbox: FakeSandbox }));

it.each([false, true])(
  "cancels a command when aborted, pending startup %s",
  async (pendingStartup) => {
    const h = await buddy({
      token: "fake",
      workspace: "test",
      project: "test",
    }).create({}, ctx);
    const box = boxes.get(h.id)!;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = box.runCommand.bind(box);
    const kill = vi.spyOn(FakeCommand.prototype, "kill");
    const start = vi
      .spyOn(box, "runCommand")
      .mockImplementationOnce(async (opts) => {
        if (pendingStartup) await gate;
        return run(opts);
      });
    const controller = new AbortController();
    const exec = h.exec("sleep 30", {}, { ...ctx, signal: controller.signal });
    const result = (async () => {
      for await (const _event of exec) {
        /* drain */
      }
    })().then(
      () => undefined,
      (error: unknown) => error
    );
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalled(), {
        timeout: 500,
      });
      if (!pendingStartup) await exec.pid;
      controller.abort();
      release();
      await vi.waitFor(() => expect(kill).toHaveBeenCalled(), { timeout: 500 });
      expect(await result).toMatchObject({ code: "Timeout", aborted: true });
    } finally {
      release();
      for (const command of box.commands) await command.kill();
      await h.destroy(ctx);
      kill.mockRestore();
      start.mockRestore();
    }
  }
);

it("passes MiniShell live:true offline conformance without loading the optional SDK", async () => {
  const provider = buddy({
    token: "fake",
    workspace: "test",
    project: "test",
    previewAuth: { username: "test", password: "test" },
  });
  const report = await runConformance(provider, { live: true });
  expect(report.checks.filter((check) => !check.ok)).toEqual([]);
  expect(report.passed).toBe(true);
  expect(report.checks.length).toBeGreaterThan(30);
  console.info(
    `Buddy offline conformance: ${report.checks.length} checks passed`
  );
  for (const box of boxes.values()) checkFacade(box);
}, 30_000);
