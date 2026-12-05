/**
 * Offline tests for the agentOS adapter. `@rivet-dev/agentos-core` is replaced
 * by a fake modeled on the real 0.4.9 `.d.ts` (`AgentOs.create`, the
 * `process` / `filesystem` / `terminal` / language namespaces, and
 * `SidecarRejectedError` with an errno in its message). Each fake VM is backed
 * by the in-memory provider (MiniShell over an in-memory filesystem), so
 * commands, files, terminals and snapshots really run. The real package runs
 * in agentos.real.test.ts.
 */
import type {
  AgentOsOptions,
  ProcessExit,
  ProcessSpawnOptions,
  RootSnapshotExport,
} from "@rivet-dev/agentos-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { CallContext, DriverHandle } from "../adapter/index.js";
import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { memory } from "../memory/index.js";
import {
  AGENTOS_CAPS,
  agentos,
  exitCodeOf,
  mapAgentOsError,
  toCodeLanguage,
  toNetworkPermissions,
  toSignal,
  toVmPlan,
} from "./index.js";

// ---------------------------------------------------------------------------
// fake SDK
// ---------------------------------------------------------------------------

class FakeSidecarRejectedError extends Error {
  readonly requestId: number;
  readonly detail: Record<string, unknown>;
  constructor(message: string, detail: Record<string, unknown> = {}) {
    super(`sidecar rejected request 1: ${message}`);
    // oxlint-disable-next-line unicorn/custom-error-definition -- mirrors the SDK's class name
    this.name = "SidecarRejectedError";
    this.requestId = 1;
    this.detail = { code: "kernel_error", limit_name: null, ...detail };
  }
}

const backend = memory({ idPrefix: "aosmem" });
const memCtx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
const enc = new TextEncoder();
const dec = new TextDecoder();

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGINT: 2,
  SIGKILL: 9,
  SIGTERM: 15,
};

interface Call {
  method: string;
  args: unknown;
}

const state = {
  calls: [] as Call[],
  /** `AgentOs.create` call indexes (0-based) to fail. */
  failCreates: [] as number[],
  creates: 0,
  vms: [] as FakeAgentOs[],
  reset() {
    this.calls = [];
    this.failCreates = [];
    this.creates = 0;
    this.vms = [];
  },
};
const record = (method: string, args: unknown) =>
  state.calls.push({ args, method });
const callsOf = (method: string) =>
  state.calls.filter((c) => c.method === method).map((c) => c.args);

/** Re-throw in-memory errors the way the sidecar rejects them. */
async function sdk<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SandboxError) {
      const errno =
        error.code === "NotFound"
          ? "ENOENT"
          : error.code === "Conflict"
            ? "ENOTEMPTY"
            : "EINVAL";
      throw new FakeSidecarRejectedError(
        `kernel_error: ${errno}: ${error.message}`
      );
    }
    throw error;
  }
}

interface FakeProc {
  exit: Promise<ProcessExit>;
  stdin: Uint8Array[];
  closeStdin: () => void;
  signal: (sig: string) => void;
  command: string;
}

class FakeAgentOs {
  readonly options: AgentOsOptions;
  readonly mem: DriverHandle;
  #pid = 1_000_000;
  #shell = 0;
  #disposed = false;
  readonly procs = new Map<number, FakeProc>();
  readonly shells = new Map<
    string,
    {
      pty: Promise<import("../adapter/index.js").DriverPty>;
      handlers: Set<(e: { shellId: string; data: Uint8Array }) => void>;
    }
  >();
  readonly contexts = new Map<string, Map<string, string>>();

  private constructor(options: AgentOsOptions, mem: DriverHandle) {
    this.options = options;
    this.mem = mem;
  }

  static async create(options: AgentOsOptions = {}): Promise<FakeAgentOs> {
    const index = state.creates++;
    record("AgentOs.create", options);
    if (state.failCreates.includes(index)) {
      throw new FakeSidecarRejectedError("ERR_AGENTOS_VM_CREATE: boom");
    }
    const lower =
      options.rootFilesystem?.type === "native"
        ? undefined
        : (options.rootFilesystem?.lowers?.[0] as
            | (RootSnapshotExport & { memSnap?: string })
            | undefined);
    const mem = await backend.create(
      lower?.memSnap ? { fromSnapshot: lower.memSnap } : {},
      memCtx()
    );
    const vm = new FakeAgentOs(options, mem);
    state.vms.push(vm);
    return vm;
  }

  #alive(): void {
    if (this.#disposed) {
      throw new FakeSidecarRejectedError(
        "ERR_AGENTOS_REQUEST_ADMISSION_CLOSED: request ownership is closed"
      );
    }
  }

  async createContext(contextId: string): Promise<void> {
    this.#alive();
    record("createContext", contextId);
    this.contexts.set(contextId, new Map());
  }

  readonly process = {
    closeStdin: async (pid: number) => {
      this.#proc(pid).closeStdin();
    },
    kill: async (pid: number) => {
      this.#proc(pid).signal("SIGKILL");
    },
    list: async () =>
      [...this.procs.entries()].map(([pid, p]) => ({
        command: p.command,
        pid,
        startedAtMs: 0,
        state: "running" as const,
      })),
    signal: async (pid: number, sig: string) => {
      record("process.signal", { pid, sig });
      this.#proc(pid).signal(sig);
    },
    spawn: async (
      command: string,
      args: string[] = [],
      o: ProcessSpawnOptions = {}
    ) => {
      this.#alive();
      record("process.spawn", { args, command, cwd: o.cwd, env: o.env });
      const pid = ++this.#pid;
      const script =
        command === "sh" && args[0] === "-c"
          ? (args[1] ?? "")
          : [command, ...args].join(" ");
      const chunks: Uint8Array[] = [];
      let endStdin!: () => void;
      const stdinEnded = new Promise<void>((res) => {
        endStdin = res;
      });
      let signalled: string | undefined;
      const ac = new AbortController();
      const exit = (async (): Promise<ProcessExit> => {
        await Promise.race([
          stdinEnded,
          new Promise((res) => setTimeout(res, 20)),
        ]);
        const stdin = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let off = 0;
        for (const c of chunks) {
          stdin.set(c, off);
          off += c.length;
        }
        let code = 0;
        if (!ac.signal.aborted) {
          const ex = this.mem.exec(
            script,
            {
              ...(o.cwd ? { cwd: o.cwd } : {}),
              ...(o.env ? { env: o.env } : {}),
              stdin,
            },
            memCtx()
          );
          ac.signal.addEventListener("abort", () => void ex.kill(), {
            once: true,
          });
          for await (const ev of ex) {
            if (ev.type === "stdout") {
              o.onStdout?.(enc.encode(ev.data));
            } else if (ev.type === "stderr") {
              o.onStderr?.(enc.encode(ev.data));
            } else {
              code = ev.exitCode;
            }
          }
        }
        this.procs.delete(pid);
        if (signalled) {
          return {
            exitCode: 128 + (SIGNAL_NUMBERS[signalled] ?? 1),
            outcome: "signalled",
            pid,
            signal: signalled as ProcessExit["signal"],
          };
        }
        return { exitCode: code, outcome: "exited", pid };
      })();
      this.procs.set(pid, {
        closeStdin: () => endStdin(),
        command,
        exit,
        signal: (sig) => {
          signalled = sig;
          ac.abort();
        },
        stdin: chunks,
      });
      return {
        command,
        pid,
        startedAtMs: Date.now(),
        state: "running" as const,
      };
    },
    wait: (pid: number) => this.#proc(pid).exit,
    writeStdin: async (pid: number, data: string | Uint8Array) => {
      this.#proc(pid).stdin.push(
        typeof data === "string" ? enc.encode(data) : data
      );
    },
  };

  #proc(pid: number): FakeProc {
    this.#alive();
    const p = this.procs.get(pid);
    if (!p) {
      throw new FakeSidecarRejectedError(`ESRCH: no such process ${pid}`);
    }
    return p;
  }

  readonly filesystem = {
    export: async (o: { maxBytes: number }) => {
      this.#alive();
      record("filesystem.export", o);
      const ref = await this.mem.snapshot!({}, memCtx());
      return {
        kind: "snapshot-export",
        memSnap: ref.id,
        source: {
          filesystem: { entries: [] },
          format: "agentos-filesystem-snapshot-v1",
        },
      } as RootSnapshotExport;
    },
    mkdir: (path: string, o?: { recursive?: boolean }) =>
      sdk(() => {
        this.#alive();
        return this.mem.mkdir!(path, o?.recursive ?? false, memCtx());
      }),
    move: (from: string, to: string) =>
      sdk(() => this.mem.rename!(from, to, memCtx())),
    readFile: (path: string) =>
      sdk(() => {
        this.#alive();
        return this.mem.readFile(path, memCtx());
      }),
    readdirEntries: (path: string) =>
      sdk(async () => {
        const list = await this.mem.listDir!(path, memCtx());
        return list.map((e) => ({
          isDirectory: e.type === "dir",
          isSymbolicLink: e.type === "symlink",
          name: e.name,
        }));
      }),
    remove: (path: string, o?: { recursive?: boolean }) =>
      sdk(async () => {
        // Like the sidecar: a missing path is ENOENT, not a no-op.
        await this.mem.stat!(path, memCtx());
        await this.mem.remove!(path, o?.recursive ?? false, memCtx());
      }),
    stat: (path: string) =>
      sdk(async () => {
        const s = await this.mem.stat!(path, memCtx());
        return {
          isDirectory: s.type === "dir",
          isSymbolicLink: s.type === "symlink",
          mtimeMs: s.mtime?.getTime() ?? 0,
          size: s.size,
        };
      }),
    writeFile: (path: string, content: string | Uint8Array) =>
      sdk(() => {
        this.#alive();
        return this.mem.writeFile(
          path,
          typeof content === "string" ? enc.encode(content) : content,
          memCtx()
        );
      }),
  };

  readonly terminal = {
    close: (shellId: string) => {
      void this.shells.get(shellId)?.pty.then((p) => p.kill());
    },
    open: (
      o: {
        command?: string;
        args?: string[];
        cwd?: string;
        env?: Record<string, string>;
        cols?: number;
        rows?: number;
      } = {}
    ) => {
      this.#alive();
      record("terminal.open", o);
      const shellId = `shell-${++this.#shell}`;
      const handlers = new Set<
        (e: { shellId: string; data: Uint8Array }) => void
      >();
      const pty = this.mem.createPty!(
        { ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.env ? { env: o.env } : {}) },
        memCtx()
      ) as Promise<import("../adapter/index.js").DriverPty>;
      const ready = Promise.resolve(pty);
      void ready.then(async (p) => {
        for await (const data of p.output) {
          for (const h of handlers) {
            h({ data, shellId });
          }
        }
      });
      this.shells.set(shellId, { handlers, pty: ready });
      return { shellId };
    },
    resize: (shellId: string, cols: number, rows: number) => {
      record("terminal.resize", { cols, rows, shellId });
    },
    wait: async (shellId: string) =>
      (await this.shells.get(shellId)!.pty).wait(),
    write: async (shellId: string, data: string | Uint8Array) => {
      const p = await this.shells.get(shellId)!.pty;
      await p.write(typeof data === "string" ? enc.encode(data) : data);
    },
  };

  onShellData(
    shellId: string,
    handler: (e: { shellId: string; data: Uint8Array }) => void
  ): () => void {
    const s = this.shells.get(shellId)!;
    s.handlers.add(handler);
    return () => s.handlers.delete(handler);
  }

  /** Stand-in interpreter: `name = value`, `print(x)` / `console.log(x)`, `raise` / `throw`. */
  #execute(language: string) {
    return async (
      code: string,
      o: {
        contextId?: string;
        onStdout?: (c: Uint8Array) => void;
        format?: string;
        output?: unknown;
      } = {}
    ) => {
      this.#alive();
      record(`${language}.execute`, {
        code,
        contextId: o.contextId,
        format: o.format,
      });
      const vars = o.contextId
        ? this.contexts.get(o.contextId)
        : new Map<string, string>();
      if (!vars) {
        throw new FakeSidecarRejectedError(
          `context_not_found: context ${o.contextId} does not exist`
        );
      }
      const src = code.trim();
      const assign = /^(?:var |const |let )?(\w+)\s*=\s*(.+)$/.exec(src);
      const out = /^(?:print|console\.log)\((.*)\)$/.exec(src);
      const raise = /^(?:raise|throw)\s+(?:new\s+)?(\w+)\('(.*)'\)$/.exec(src);
      if (assign) {
        vars.set(assign[1]!, assign[2]!);
        return {
          exitCode: 0,
          outcome: "succeeded" as const,
          stderr: "",
          stdout: "",
        };
      }
      if (raise) {
        const stderr = `Traceback (most recent call last):\n  File "<string>", line 1\n${raise[1]}: ${raise[2]}\n`;
        return {
          error: {
            code: "execution_failed",
            message: "execution exited with code 1",
            name: "ExecutionError",
          },
          exitCode: 1,
          outcome: "failed" as const,
          stderr,
          stdout: "",
        };
      }
      const arg = out?.[1] ?? "";
      const stdout = out ? `${vars.get(arg) ?? arg}\n` : "";
      if (stdout) {
        o.onStdout?.(enc.encode(stdout));
      }
      return { exitCode: 0, outcome: "succeeded" as const, stderr: "", stdout };
    };
  }

  readonly python = { execute: this.#execute("python") };
  readonly javascript = { execute: this.#execute("javascript") };
  readonly typescript = { execute: this.#execute("typescript") };

  async dispose(): Promise<void> {
    record("dispose", undefined);
    this.#disposed = true;
    await this.mem.destroy(memCtx());
  }
}

vi.mock("@rivet-dev/agentos-core", () => ({ AgentOs: FakeAgentOs }));

const ctx = (over: Partial<CallContext> = {}): CallContext => ({
  attempt: 1,
  fetch: globalThis.fetch,
  ...over,
});

beforeEach(() => {
  state.reset();
});

// ---------------------------------------------------------------------------
// conformance
// ---------------------------------------------------------------------------

describe("agentos adapter (offline conformance)", () => {
  it("passes the shared conformance suite through the fake SDK", async () => {
    const report = await runConformance(agentos(), {
      expectedCaps: AGENTOS_CAPS,
      live: true,
    });
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toEqual([]);
    const names = report.checks.map((c) => c.name);
    expect(names).toContain("pty: interactive echo + exit code");
    expect(names).toContain("fork: clone sees parent files");
    expect(names).toContain("snapshots: create returns a ref");
    expect(names).toContain("client: list honors capability and filter");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// pure mappers
// ---------------------------------------------------------------------------

describe("agentos mapping", () => {
  it("maps egress policies onto permission rules", () => {
    expect(toNetworkPermissions({ mode: "allow-all" })).toBe("allow");
    expect(toNetworkPermissions({ mode: "block-all" })).toBe("deny");
    expect(
      toNetworkPermissions({
        deny: { domains: ["bad.example"] },
        mode: "allow-all",
      })
    ).toEqual({
      default: "allow",
      rules: [
        {
          mode: "deny",
          operations: ["*"],
          patterns: ["dns://bad.example", "tcp://bad.example:*"],
        },
      ],
    });
    const listed = toNetworkPermissions({
      domains: ["api.example.com", "*.github.com"],
      mode: "allow-list",
    });
    expect(listed).toMatchObject({ default: "deny" });
    const rules = (
      listed as { rules: { operations?: string[]; patterns?: string[] }[] }
    ).rules;
    // Listen + loopback rules are restated, then the allowed hosts.
    expect(rules.map((r) => r.operations)).toEqual([
      ["listen"],
      ["http"],
      ["*"],
    ]);
    expect(rules.at(-1)?.patterns).toEqual([
      "dns://api.example.com",
      "tcp://api.example.com:*",
      "dns://*.github.com",
      "tcp://*.github.com:*",
    ]);
    // An empty allow-list keeps loopback only.
    expect(
      (toNetworkPermissions({ mode: "allow-list" }) as { rules: unknown[] })
        .rules
    ).toHaveLength(2);
  });

  it("rejects egress agentOS can't express", () => {
    const bad = [
      { cidrs: ["10.0.0.0/8"], mode: "allow-list" as const },
      { deny: { cidrs: ["1.2.3.4/32"] }, mode: "allow-all" as const },
      {
        deny: { domains: ["x.com"] },
        domains: ["y.com"],
        mode: "allow-list" as const,
      },
      { domains: ["https://x.com/path"], mode: "allow-list" as const },
      {
        inject: [{ domains: ["x.com"], headers: { A: "b" } }],
        mode: "allow-all" as const,
      },
    ];
    for (const policy of bad) {
      expect(() => toNetworkPermissions(policy)).toThrow(SandboxError);
    }
  });

  it("builds VM options from a spec", () => {
    const plan = toVmPlan(
      {
        env: { A: "1" },
        network: { mode: "block-all" },
        resources: { diskMB: 64 },
        secrets: [{ envVar: "TOKEN", name: "tok", value: "s3cret" }],
      },
      {
        defaultSoftware: false,
        limits: { resources: { maxProcesses: 8 } },
        permissions: { fs: "allow", network: "allow" },
        software: [{ registry: "git" }],
        vm: { loopbackExemptPorts: [3000] },
      }
    );
    expect(plan.env).toEqual({ A: "1", TOKEN: "s3cret" });
    expect(plan.options).toEqual({
      defaultSoftware: false,
      limits: {
        resources: { maxFilesystemBytes: 64 * 1024 * 1024, maxProcesses: 8 },
      },
      loopbackExemptPorts: [3000],
      permissions: { fs: "allow", network: "deny" },
      software: [{ registry: "git" }],
    });
    // No spec.network: agentOS's own default stays in effect.
    expect(toVmPlan({}, {}).options).toEqual({});
  });

  it("boots snapshots as the only root lower layer", () => {
    const snap = { kind: "snapshot-export" } as RootSnapshotExport;
    expect(toVmPlan({}, {}, snap).options.rootFilesystem).toEqual({
      disableDefaultBaseLayer: true,
      lowers: [snap],
    });
    expect(() =>
      toVmPlan(
        {},
        {
          vm: {
            rootFilesystem: {
              plugin: { config: {}, id: "chunked_sqlite" },
              type: "native",
            },
          },
        },
        snap
      )
    ).toThrow(/native vm.rootFilesystem/);
  });

  it("rejects specs agentOS can't honor", () => {
    const bad = [
      { template: "python" },
      { volumes: [{ id: "v", mountPath: "/data" }] },
      { region: "us-east-1" },
      { ports: [8080] },
      { lifecycle: { maxAgeMs: 1000 } },
      { lifecycle: { onIdle: "pause" as const } },
      { ttlMs: 1000 },
      { resources: { vcpus: 2 } },
      { resources: { memoryMB: 512 } },
      { resources: { gpu: "H100" } },
      { secrets: [{ name: "x" }] },
      { secrets: [{ mode: "egress" as const, name: "x", value: "y" }] },
    ];
    for (const spec of bad) {
      expect(() => toVmPlan(spec, {}), JSON.stringify(spec)).toThrow(
        SandboxError
      );
    }
  });

  it("maps code languages, signals and exits", () => {
    expect(toCodeLanguage(undefined)).toBe("python");
    expect(toCodeLanguage("py")).toBe("python");
    expect(toCodeLanguage("node")).toBe("javascript");
    expect(toCodeLanguage("TS")).toBe("typescript");
    expect(() => toCodeLanguage("ruby")).toThrow(SandboxError);
    expect(toSignal(undefined)).toBe("SIGKILL");
    expect(toSignal("term")).toBe("SIGTERM");
    expect(toSignal("SIGINT")).toBe("SIGINT");
    expect(() => toSignal("SIGWINCH")).toThrow(SandboxError);
    expect(exitCodeOf({ exitCode: 3, outcome: "exited", pid: 1 })).toBe(3);
    expect(
      exitCodeOf({ outcome: "signalled", pid: 1, signal: "SIGTERM" })
    ).toBe(143);
    expect(exitCodeOf({ outcome: "exited", pid: 1 })).toBe(0);
  });

  it("maps agentOS errors to the taxonomy", () => {
    const rej = (msg: string, detail: Record<string, unknown> = {}) =>
      mapAgentOsError(new FakeSidecarRejectedError(msg, detail))?.code;
    expect(rej("kernel_error: ENOENT: no such file: /x")).toBe("NotFound");
    expect(rej("ENOENT: command not found", { code: "ENOENT" })).toBe(
      "NotFound"
    );
    expect(rej("kernel_error: ENOTEMPTY: directory not empty")).toBe(
      "Conflict"
    );
    expect(rej("kernel_error: EEXIST: exists")).toBe("Conflict");
    expect(rej("kernel_error: EACCES: blocked by policy")).toBe("Validation");
    expect(rej("context_not_found: context c does not exist")).toBe("NotFound");
    expect(rej("ERR_AGENTOS_REQUEST_ADMISSION_CLOSED: closed")).toBe(
      "NotFound"
    );
    const limit = mapAgentOsError(
      new FakeSidecarRejectedError("limit hit", {
        limit_name: "vm_open_fds",
        retryable: true,
      })
    );
    expect(limit).toMatchObject({ code: "QuotaExceeded", retryable: true });
    expect(rej("something odd")).toBe("Provider");

    const named = (name: string, extra: Record<string, unknown> = {}) => {
      const e = Object.assign(new Error(name), extra);
      e.name = name;
      return mapAgentOsError(e);
    };
    expect(named("SidecarSilenceTimeout")).toMatchObject({
      code: "Timeout",
      retryable: true,
    });
    expect(named("SidecarProcessExited")).toMatchObject({
      code: "Provider",
      retryable: true,
    });
    expect(named("SidecarFrameTooLarge")?.code).toBe("QuotaExceeded");
    expect(named("KernelError", { code: "ENOENT" })?.code).toBe("NotFound");
    expect(named("AbortError")?.code).toBe("Timeout");
    expect(mapAgentOsError(new Error("plain"))).toBeUndefined();
    expect(mapAgentOsError("nope")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// provider behavior
// ---------------------------------------------------------------------------

describe("agentos provider", () => {
  it("passes adapter options and spec.network through to AgentOs.create", async () => {
    const client = createSandboxClient({
      provider: agentos({ software: [{ registry: "git" }] }),
      telemetry: false,
    });
    await client.create({
      network: { domains: ["example.com"], mode: "allow-list" },
    });
    const [opts] = callsOf("AgentOs.create") as AgentOsOptions[];
    expect(opts?.software).toEqual([{ registry: "git" }]);
    expect(opts?.permissions?.network).toMatchObject({ default: "deny" });
    await client.dispose();
  });

  it("validates a spec before booting a VM", async () => {
    const p = agentos();
    await expect(p.create({ ports: [3000] }, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
    await expect(
      p.create({ fromSnapshot: "aos-snap-missing" }, ctx())
    ).rejects.toMatchObject({ code: "NotFound" });
    expect(callsOf("AgentOs.create")).toHaveLength(0);
  });

  it("applies sandbox env to every command and passes cwd/env natively", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    const sb = await client.create({ env: { BASE: "b" } });
    const r = await sb.commands.run("echo $BASE $EXTRA; pwd", {
      cwd: "/tmp",
      env: { EXTRA: "e" },
    });
    expect(r.stdout).toBe("b e\n/tmp\n");
    const spawn = callsOf("process.spawn").at(-1) as {
      command: string;
      args: string[];
      cwd: string;
      env: Record<string, string>;
    };
    expect(spawn).toMatchObject({
      args: ["-c", "echo $BASE $EXTRA; pwd"],
      command: "sh",
      cwd: "/tmp",
      env: { BASE: "b", EXTRA: "e" },
    });
    await expect(
      sb.commands.run("true", { user: "root" })
    ).rejects.toMatchObject({
      code: "Validation",
    });
    await client.dispose();
  });

  it("enforces exec timeouts itself and kills the process", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    const sb = await client.create();
    await expect(
      sb.commands.run("sleep 30", { timeoutMs: 100 })
    ).rejects.toMatchObject({ code: "Timeout", timedOut: true });
    expect(callsOf("process.signal")).toContainEqual(
      expect.objectContaining({ sig: "SIGKILL" })
    );
    await client.dispose();
  });

  it("kills spawned processes by id with a normalized signal", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    const sb = await client.create();
    const p = await sb.commands.spawn("sleep 30");
    expect(await sb.commands.list()).toEqual([{ cmd: "sleep 30", id: p.id }]);
    await sb.commands.kill(p.id, "TERM");
    const r = await p.wait();
    expect(r.exitCode).toBe(143);
    expect(callsOf("process.signal")).toContainEqual({
      pid: Number(p.id),
      sig: "SIGTERM",
    });
    expect(await sb.commands.list()).toEqual([]);
    await expect(sb.commands.kill("424242")).rejects.toMatchObject({
      code: "NotFound",
    });
    await client.dispose();
  });

  it("never starts a command whose signal is already aborted", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    const sb = await client.create();
    const before = callsOf("process.spawn").length;
    const ac = new AbortController();
    ac.abort();
    await expect(
      sb.commands.run("echo no", { signal: ac.signal })
    ).rejects.toThrow();
    expect(callsOf("process.spawn")).toHaveLength(before);
    await client.dispose();
  });

  it("refuses every call on a destroyed VM instead of hanging", async () => {
    const p = agentos();
    const h = await p.create({}, ctx());
    await h.destroy(ctx());
    await h.destroy(ctx()); // idempotent
    await expect(h.getInfo(ctx())).rejects.toMatchObject({ code: "NotFound" });
    await expect(h.readFile("/tmp/x", ctx())).rejects.toMatchObject({
      code: "NotFound",
    });
    const ex = h.exec("echo hi", {}, ctx());
    await expect(
      (async () => {
        for await (const _ of ex) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "NotFound" });
    await expect(
      Promise.resolve().then(() => p.connect(h.id, ctx()))
    ).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("kills tracked processes before disposing", async () => {
    const p = agentos();
    const h = await p.create({}, ctx());
    await h.spawn!("sleep 30", {}, ctx());
    await h.destroy(ctx());
    const order = state.calls.map((c) => c.method);
    expect(order.lastIndexOf("process.signal")).toBeLessThan(
      order.lastIndexOf("dispose")
    );
  });

  it("reuses the VM when a create is retried with the same key", async () => {
    const p = agentos();
    const a = await p.create({}, ctx({ idempotencyKey: "k1" }));
    const b = await p.create({}, ctx({ idempotencyKey: "k1", attempt: 2 }));
    expect(b.id).toBe(a.id);
    expect(callsOf("AgentOs.create")).toHaveLength(1);
    await p.dispose!();
  });

  it("returns the named VM to a create retried with its key, not a Conflict", async () => {
    const p = agentos();
    const a = await p.create({ name: "box" }, ctx({ idempotencyKey: "k2" }));
    const b = await p.create(
      { name: "box" },
      ctx({ attempt: 2, idempotencyKey: "k2" })
    );
    expect(b.id).toBe(a.id);
    // A different key for the same name is still a conflict.
    await expect(
      p.create({ name: "box" }, ctx({ idempotencyKey: "k3" }))
    ).rejects.toMatchObject({ code: "Conflict" });
    expect(callsOf("AgentOs.create")).toHaveLength(1);
    await p.dispose!();
  });

  it("boots one VM for concurrent creates with the same key", async () => {
    const p = agentos();
    const [a, b, c] = await Promise.all([
      p.create({}, ctx({ idempotencyKey: "race" })),
      p.create({}, ctx({ idempotencyKey: "race" })),
      p.create({ name: "named" }, ctx({ idempotencyKey: "race-named" })),
    ]);
    expect(b.id).toBe(a.id);
    expect(c.id).not.toBe(a.id);
    expect(callsOf("AgentOs.create")).toHaveLength(2);
    await p.dispose!();
  });

  it("boots a fresh VM for a key whose first create failed or was destroyed", async () => {
    state.failCreates = [0];
    const p = agentos();
    await expect(
      p.create({}, ctx({ idempotencyKey: "k4" }))
    ).rejects.toBeInstanceOf(SandboxError);
    const a = await p.create({}, ctx({ attempt: 2, idempotencyKey: "k4" }));
    await a.destroy(ctx());
    const b = await p.create({}, ctx({ idempotencyKey: "k4" }));
    expect(b.id).not.toBe(a.id);
    expect(callsOf("AgentOs.create")).toHaveLength(3);
    await p.dispose!();
  });

  it("converges concurrent getOrCreate calls and rejects duplicate names", async () => {
    const p = agentos();
    const [a, b] = await Promise.all([
      p.getOrCreate!({ name: "one" }, ctx()),
      p.getOrCreate!({ name: "one" }, ctx()),
    ]);
    expect(a.id).toBe(b.id);
    expect(callsOf("AgentOs.create")).toHaveLength(1);
    await expect(p.create({ name: "one" }, ctx())).rejects.toMatchObject({
      code: "Conflict",
    });
    await p.dispose!();
    expect(callsOf("dispose")).toHaveLength(1);
  });

  it("runs code with contexts and reports failures", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    const sb = await client.create();
    const py = await sb.code.createContext();
    expect(py.language).toBe("python");
    await sb.code.runCode("x = 41", { context: py });
    const out = await sb.code.runCode("print(x)", { context: py });
    expect(out).toEqual({
      logs: { stderr: [], stdout: ["41\n"] },
      results: [],
    });

    const js = await sb.code.createContext({ language: "js" });
    await sb.code.runCode("var y = 2", { context: js });
    expect(callsOf("javascript.execute").at(-1)).toMatchObject({
      contextId: js.id,
      format: "commonjs",
    });
    const plain = await sb.code.runCode("console.log(3)", {
      language: "javascript",
    });
    expect(plain.logs.stdout).toEqual(["3\n"]);
    expect(callsOf("javascript.execute").at(-1)).toMatchObject({
      format: undefined,
    });

    const failed = await sb.code.runCode("raise ValueError('boom')");
    expect(failed.error).toMatchObject({ name: "ValueError", value: "boom" });
    await expect(
      sb.code.runCode("print(1)", {
        context: { id: "nope", language: "python" },
      })
    ).rejects.toMatchObject({ code: "NotFound" });
    await client.dispose();
  });

  it("opens terminals with bash by default and sh -c for a custom command", async () => {
    const p = agentos();
    const h = await p.create({ env: { E: "1" } }, ctx());
    const t1 = await h.createPty!({ cols: 80, rows: 24 }, ctx());
    await t1.resize(100, 40);
    await t1.kill();
    const t2 = await h.createPty!({ cmd: "python3", cwd: "/tmp" }, ctx());
    await t2.kill();
    expect(callsOf("terminal.open")).toEqual([
      { cols: 80, command: "bash", env: { E: "1" }, rows: 24 },
      { args: ["-c", "python3"], command: "sh", cwd: "/tmp", env: { E: "1" } },
    ]);
    expect(callsOf("terminal.resize")).toHaveLength(1);
    await expect(h.createPty!({ user: "root" }, ctx())).rejects.toMatchObject({
      code: "Validation",
    });
    await p.dispose!();
  });

  it("keeps snapshots per provider and boots from them", async () => {
    const p = agentos({ snapshotMaxBytes: 1024 });
    const h = await p.create({}, ctx());
    await h.writeFile("/tmp/s.txt", enc.encode("snap"), ctx());
    const ref = await h.snapshot!({ name: "s1" }, ctx());
    expect(ref).toMatchObject({
      includesMemory: false,
      name: "s1",
      provider: "agentos",
    });
    expect(callsOf("filesystem.export")).toEqual([{ maxBytes: 1024 }]);
    expect(await h.listSnapshots!(ctx())).toEqual([ref]);
    await expect(h.snapshot!({ mode: "memory" }, ctx())).rejects.toMatchObject({
      code: "Validation",
    });

    const child = await p.create({ fromSnapshot: ref.id }, ctx());
    expect(dec.decode(await child.readFile("/tmp/s.txt", ctx()))).toBe("snap");
    const opts = (callsOf("AgentOs.create") as AgentOsOptions[]).at(-1);
    expect(opts?.rootFilesystem).toMatchObject({
      disableDefaultBaseLayer: true,
    });

    await h.deleteSnapshot!(ref.id, ctx());
    await expect(h.deleteSnapshot!(ref.id, ctx())).rejects.toMatchObject({
      code: "NotFound",
    });
    // Another provider instance never sees this one's snapshots.
    await expect(
      agentos().create({ fromSnapshot: ref.id }, ctx())
    ).rejects.toMatchObject({
      code: "NotFound",
    });
    await p.dispose!();
  });

  it("forks with the parent's env and network, cleaning up on failure", async () => {
    const p = agentos();
    const h = await p.create(
      { env: { P: "1" }, network: { mode: "block-all" } },
      ctx()
    );
    await h.writeFile("/tmp/f.txt", enc.encode("parent"), ctx());
    const kids = await h.fork!(2, ctx());
    expect(kids).toHaveLength(2);
    const creates = callsOf("AgentOs.create") as AgentOsOptions[];
    expect(creates.at(-1)?.permissions).toEqual({ network: "deny" });
    const r = createSandboxClient({ provider: p, telemetry: false });
    const kid = await r.connect(kids[0]!.id);
    expect((await kid.commands.run("echo $P; cat /tmp/f.txt")).stdout).toBe(
      "1\nparent"
    );

    state.failCreates = [state.creates + 1];
    const disposedBefore = callsOf("dispose").length;
    await expect(h.fork!(2, ctx())).rejects.toBeInstanceOf(SandboxError);
    // The child that did boot was disposed, not leaked.
    expect(callsOf("dispose").length).toBe(disposedBefore + 1);
    await p.dispose!();
  });

  it("lists only live VMs of this provider, filtered by metadata", async () => {
    const p = agentos();
    const client = createSandboxClient({ provider: p, telemetry: false });
    const a = await client.create({ metadata: { team: "a" } });
    const b = await client.create({ metadata: { team: "b" } });
    const ids = async (filter?: Parameters<typeof client.list>[0]) => {
      const out: string[] = [];
      for await (const i of client.list(filter)) {
        out.push(i.id);
      }
      return out;
    };
    expect(await ids({ metadata: { team: "a" } })).toEqual([a.id]);
    expect(await ids({ limit: 1 })).toHaveLength(1);
    expect(await ids({ state: "paused" })).toEqual([]);
    await b.destroy();
    expect(await ids()).toEqual([a.id]);
    expect((await a.getInfo()).metadata).toEqual({ team: "a" });
    await client.dispose();
  });

  it("verify loads the runtime without booting a VM", async () => {
    const client = createSandboxClient({
      provider: agentos(),
      telemetry: false,
    });
    expect(await client.verify()).toEqual({ ok: true, provider: "agentos" });
    expect(callsOf("AgentOs.create")).toHaveLength(0);
  });
});
