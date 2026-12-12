import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSandboxClient } from "../internal/client.js";
import type {
  CallContext,
  DriverProcess,
  ExecOptions,
} from "../internal/types.js";
import { memory } from "../memory/index.js";
import { failing } from "../testing/index.js";
import {
  MCP_TOOL_NAMES,
  TRUNCATION_MARKER,
  createMcpServer,
  truncateOutput,
} from "./index.js";
import type { CreateMcpServerOptions, SboxMcpServer } from "./index.js";

const open: SboxMcpServer[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

async function connect(
  opts: Partial<CreateMcpServerOptions> = {}
): Promise<{ mcp: SboxMcpServer; client: Client }> {
  const mcp = createMcpServer({
    provider: memory(),
    ...opts,
  } as CreateMcpServerOptions);
  open.push(mcp);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverSide);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientSide);
  return { client, mcp };
}

interface Called {
  text: string;
  isError: boolean;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<Called> {
  const res = (await client.callTool({ arguments: args, name })) as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return {
    isError: res.isError === true,
    text: res.content.map((c) => c.text).join("\n"),
  };
}

async function create(client: Client): Promise<string> {
  const res = await call(client, "sbox_create");
  expect(res.isError).toBe(false);
  const id = /sandboxId: (\S+)/.exec(res.text)?.[1];
  expect(id).toBeDefined();
  return id as string;
}

describe("tool schemas", () => {
  it("registers every tool the memory provider supports, with strict object schemas", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).toSorted()).toEqual(
      [...MCP_TOOL_NAMES].toSorted()
    );
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description?.length).toBeGreaterThan(20);
    }
  });

  it("reuses the agent-tools schemas and adds sandboxId", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    const exec = tools.find((t) => t.name === "sbox_exec");
    expect(Object.keys(exec?.inputSchema.properties ?? {}).toSorted()).toEqual([
      "command",
      "cwd",
      "sandboxId",
      "timeoutMs",
    ]);
    expect(exec?.inputSchema.required?.toSorted()).toEqual([
      "command",
      "sandboxId",
    ]);
    const expose = tools.find((t) => t.name === "sbox_expose_port");
    expect(Object.keys(expose?.inputSchema.properties ?? {})).not.toContain(
      "private"
    );
    expect(
      tools.find((t) => t.name === "sbox_destroy")?.annotations
    ).toMatchObject({ destructiveHint: true });
  });

  const createProps = async (
    client: Client
  ): Promise<Record<string, { enum?: string[] }>> => {
    const { tools } = await client.listTools();
    return tools.find((t) => t.name === "sbox_create")?.inputSchema
      .properties as Record<string, { enum?: string[] }>;
  };

  it("offers ttl on create only when the provider honours a lifetime", async () => {
    // memory ignores lifecycle.maxAgeMs, so no ttlMs field.
    const { client: plain } = await connect();
    const props = await createProps(plain);
    expect(Object.keys(props).toSorted()).toEqual(["env", "size", "template"]);
    expect(props.size?.enum).toEqual(["small", "medium", "large", "xlarge"]);

    const base = memory();
    const withTtl = {
      ...base,
      flags: {
        ...base.flags,
        specSupport: { ...base.flags.specSupport, maxAgeMs: "approximate" },
      },
    } as typeof base;
    let seen: unknown;
    const baseCreate = base.create.bind(base);
    withTtl.create = (spec, ctx) => {
      seen = spec.lifecycle;
      return baseCreate(spec, ctx);
    };
    const { client } = await connect({ provider: withTtl });
    expect(Object.keys(await createProps(client))).toContain("ttlMs");
    await create(client);
    expect(seen).toMatchObject({ maxAgeMs: 3_600_000 });
    const tooLong = await call(client, "sbox_create", { ttlMs: 10 ** 9 });
    expect(tooLong.isError).toBe(true);
  });

  it("offers only the provider's own sizes", async () => {
    const base = memory();
    const tiered = {
      ...base,
      flags: { ...base.flags, sizes: { small: { vcpus: 1 } } },
    } as typeof base;
    const { client } = await connect({ provider: tiered });
    expect((await createProps(client)).size?.enum).toEqual(["small"]);
  });

  it("drops tools the provider cannot serve", async () => {
    const { client } = await connect({ provider: failing() });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("sbox_expose_port");
    expect(names).not.toContain("sbox_process_start");
    expect(names).toContain("sbox_exec");
  });

  it("registers only the requested subset", async () => {
    const { client, mcp } = await connect({
      tools: ["sbox_create", "sbox_exec", "sbox_destroy"],
    });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.toSorted()).toEqual([
      "sbox_create",
      "sbox_destroy",
      "sbox_exec",
    ]);
    expect([...mcp.tools].toSorted()).toEqual(names.toSorted());
  });

  it("rejects unknown and missing arguments", async () => {
    const { client } = await connect();
    const id = await create(client);
    const extra = await call(client, "sbox_exec", {
      command: "echo hi",
      sandboxId: id,
      shell: "zsh",
    });
    expect(extra.isError).toBe(true);
    const missing = await call(client, "sbox_exec", { sandboxId: id });
    expect(missing.isError).toBe(true);
  });
});

describe("session", () => {
  it("create -> exec -> files -> process -> port -> destroy", async () => {
    const { client, mcp } = await connect({
      allow: { privileged: true },
    });
    const id = await create(client);
    expect(mcp.sandboxIds()).toEqual([id]);

    const exec = await call(client, "sbox_exec", {
      command: "echo hello; echo oops 1>&2",
      sandboxId: id,
    });
    expect(exec.isError).toBe(false);
    expect(exec.text).toContain("exit code: 0");
    expect(exec.text).toContain("stdout:\nhello");
    expect(exec.text).toContain("stderr:\noops");

    const failed = await call(client, "sbox_exec", {
      command: "false",
      sandboxId: id,
    });
    expect(failed.text).toContain("exit code: 1");

    await call(client, "sbox_exec", {
      command: "mkdir -p /work",
      sandboxId: id,
    });
    const write = await call(client, "sbox_fs_write", {
      content: "print('hi')",
      path: "/work/main.py",
      sandboxId: id,
    });
    expect(write.isError).toBe(false);
    const read = await call(client, "sbox_fs_read", {
      path: "/work/main.py",
      sandboxId: id,
    });
    expect(read.text).toBe("print('hi')");
    const list = await call(client, "sbox_fs_list", {
      path: "/work",
      sandboxId: id,
    });
    expect(list.text).toContain("- main.py");

    const started = await call(client, "sbox_process_start", {
      command: "echo started; sleep 0.05; echo done",
      sandboxId: id,
    });
    const processId = /processId: (\S+)/.exec(started.text)?.[1];
    expect(processId).toBeDefined();
    const output = await call(client, "sbox_process_output", {
      processId,
      sandboxId: id,
      waitMs: 5000,
    });
    expect(output.text).toContain("status: exited with code 0");
    expect(output.text).toContain("started");
    expect(output.text).toContain("done");
    const again = await call(client, "sbox_process_output", {
      processId,
      sandboxId: id,
    });
    expect(again.text).toContain("(no new output)");

    const port = await call(client, "sbox_expose_port", {
      port: 3000,
      sandboxId: id,
    });
    expect(port.isError).toBe(false);
    expect(port.text).toMatch(/Port 3000 is public at https:\/\//);

    const listed = await call(client, "sbox_list");
    expect(listed.text).toContain(id);

    const destroyed = await call(client, "sbox_destroy", { sandboxId: id });
    expect(destroyed.text).toContain(`Destroyed sandbox ${id}`);
    expect(mcp.sandboxIds()).toEqual([]);

    const gone = await call(client, "sbox_exec", {
      command: "echo hi",
      sandboxId: id,
    });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("Unknown sandbox");
  });

  it("refuses sandboxes it did not create unless allowed", async () => {
    const provider = memory();
    const other = await createSandboxClient({ provider }).create();
    const { client } = await connect({ provider });
    const denied = await call(client, "sbox_exec", {
      command: "echo hi",
      sandboxId: other.id,
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("Unknown sandbox");

    const { client: allowed } = await connect({
      allow: { existingSandboxes: true },
      provider,
    });
    const ok = await call(allowed, "sbox_exec", {
      command: "echo hi",
      sandboxId: other.id,
    });
    expect(ok.text).toContain("hi");
    expect((await call(allowed, "sbox_list")).text).toContain(
      "Other sandboxes on the account"
    );
  });

  it("enforces the sandbox limit", async () => {
    const { client } = await connect({ limits: { sandboxes: 1 } });
    await create(client);
    const second = await call(client, "sbox_create");
    expect(second.isError).toBe(true);
    expect(second.text).toContain("Sandbox limit reached (1)");
  });

  it("refuses a provider's private-only preview", async () => {
    // Make the memory sandbox hand back a token-protected preview.
    const provider = memory();
    const base = provider.create.bind(provider);
    provider.create = async (spec, ctx) => {
      const handle = await base(spec, ctx);
      const expose = handle.exposePort?.bind(handle);
      return Object.assign(handle, {
        exposePort: async (port: number, _o: unknown, c: typeof ctx) => ({
          ...(await expose?.(port, { private: true }, c)),
        }),
      }) as typeof handle;
    };
    const { client: privateClient } = await connect({
      allow: { privileged: true },
      provider,
    });
    const pid = await create(privateClient);
    const res = await call(privateClient, "sbox_expose_port", {
      port: 8080,
      sandboxId: pid,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("public URLs only");
    expect(res.text).not.toContain("tok_");
  });

  it("redacts secret values from tool output", async () => {
    const secret = "sk_live_abcdef1234567890";
    const { client } = await connect({ redact: [secret] });
    const id = await create(client);
    const res = await call(client, "sbox_exec", {
      command: `echo ${secret}`,
      sandboxId: id,
    });
    expect(res.text).not.toContain(secret);
    expect(res.text).toContain("[redacted]");
  });
});

describe("policy", () => {
  it("denies sbox_expose_port by default and says how to opt in", async () => {
    const { client } = await connect();
    const id = await create(client);
    const res = await call(client, "sbox_expose_port", {
      port: 3000,
      sandboxId: id,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Denied by server policy");
    expect(res.text).toContain("--allow-privileged");
    expect(res.text).toContain("SBOX_MCP_ALLOW_PRIVILEGED");
  });

  it("does not advertise sbox_expose_port as usable unless privileged is allowed", async () => {
    const describeOf = async (
      opts: Partial<CreateMcpServerOptions>
    ): Promise<{ expose: string; created: string; instructions: string }> => {
      const { client } = await connect(opts);
      const { tools } = await client.listTools();
      const expose =
        tools.find((t) => t.name === "sbox_expose_port")?.description ?? "";
      const created = (await call(client, "sbox_create")).text;
      return {
        created,
        expose,
        instructions: client.getInstructions() ?? "",
      };
    };

    const off = await describeOf({});
    expect(off.expose).toContain("--allow-privileged");
    expect(off.expose).toMatch(/^DISABLED/);
    expect(off.created).not.toContain("sbox_expose_port");
    expect(off.instructions).toContain("sbox_expose_port is disabled");

    const on = await describeOf({ allow: { privileged: true } });
    expect(on.expose).not.toContain("DISABLED");
    expect(on.created).toContain("sbox_expose_port");
    expect(on.instructions).not.toContain("sbox_expose_port is disabled");
  });

  it("runs sbox_expose_port with allow.privileged", async () => {
    const { client } = await connect({ allow: { privileged: true } });
    const id = await create(client);
    const res = await call(client, "sbox_expose_port", {
      port: 3000,
      sandboxId: id,
    });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/Port 3000 is public at https:\/\//);
  });

  it("allows sbox_destroy on sandboxes this session created", async () => {
    const { client } = await connect();
    const id = await create(client);
    const res = await call(client, "sbox_destroy", { sandboxId: id });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`Destroyed sandbox ${id}`);
  });

  it("denies sbox_destroy on sandboxes it did not create, even with existingSandboxes", async () => {
    const provider = memory();
    const other = await createSandboxClient({ provider }).create();
    const { client } = await connect({
      allow: { existingSandboxes: true },
      provider,
    });
    // Mutating calls on the foreign sandbox pass...
    const exec = await call(client, "sbox_exec", {
      command: "echo hi",
      sandboxId: other.id,
    });
    expect(exec.isError).toBe(false);
    // ...but destroying it is denied by default.
    const res = await call(client, "sbox_destroy", {
      sandboxId: other.id,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Denied by server policy");
    expect(res.text).toContain("--allow-destructive");
    expect(res.text).toContain("SBOX_MCP_ALLOW_DESTRUCTIVE");
    // The foreign sandbox is still alive.
    expect((await other.getInfo()).state).toBe("running");
    await other.destroy();
  });

  it("lets allow.destructive destroy sandboxes it did not create", async () => {
    const provider = memory();
    const other = await createSandboxClient({ provider }).create();
    const { client } = await connect({
      allow: { destructive: true, existingSandboxes: true },
      provider,
    });
    const res = await call(client, "sbox_destroy", {
      sandboxId: other.id,
    });
    expect(res.isError).toBe(false);
    const observer = createSandboxClient({ provider });
    await expect(observer.connect(other.id)).rejects.toThrow(/no sandbox/);
  });
});

describe("shutdown", () => {
  it("destroys the session's sandboxes on close", async () => {
    const provider = memory();
    const { client, mcp } = await connect({ provider });
    const a = await create(client);
    const b = await create(client);
    await mcp.close();
    const observer = createSandboxClient({ provider });
    await expect(observer.connect(a)).rejects.toThrow(/no sandbox/);
    await expect(observer.connect(b)).rejects.toThrow(/no sandbox/);
    expect(mcp.sandboxIds()).toEqual([]);
  });

  it("destroys them when the transport closes", async () => {
    const provider = memory();
    const { client, mcp } = await connect({ provider });
    const id = await create(client);
    await client.close();
    await expect.poll(() => mcp.sandboxIds()).toEqual([]);
    const observer = createSandboxClient({ provider });
    await expect
      .poll(() =>
        observer
          .connect(id)
          .then(() => "alive")
          .catch(() => "gone")
      )
      .toBe("gone");
  });

  it("keeps them with keepAlive", async () => {
    const provider = memory();
    const { client, mcp } = await connect({ keepAlive: true, provider });
    const id = await create(client);
    await mcp.close();
    const observer = createSandboxClient({ provider });
    const sandbox = await observer.connect(id);
    expect((await sandbox.getInfo()).state).toBe("running");
  });

  it("gives up on a wedged destroy and names the sandbox that may still run", async () => {
    const provider = memory();
    const baseCreate = provider.create.bind(provider);
    provider.create = async (spec, ctx) => {
      const handle = await baseCreate(spec, ctx);
      return {
        ...handle,
        destroy: () => new Promise<void>(() => {}),
      };
    };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { client, mcp } = await connect({
        limits: { shutdownTimeoutMs: 30 },
        provider,
      });
      const id = await create(client);
      await mcp.close();
      expect(spy).toHaveBeenCalledWith(
        expect.stringContaining("may still be running")
      );
      expect(spy).toHaveBeenCalledWith(expect.stringContaining(id));
    } finally {
      spy.mockRestore();
    }
  });

  it("does not dispose a client it was handed", async () => {
    const sandboxClient = createSandboxClient({ provider: memory() });
    let disposed = false;
    const dispose = sandboxClient.dispose.bind(sandboxClient);
    sandboxClient.dispose = async () => {
      disposed = true;
      await dispose();
    };
    const { mcp } = await connect({
      client: sandboxClient,
      provider: undefined,
    });
    await mcp.close();
    expect(disposed).toBe(false);
  });
});

describe("cancellation", () => {
  it("threads the request's abort signal into exec and kills on cancel", async () => {
    const provider = memory();
    const baseCreate = provider.create.bind(provider);
    let seen: AbortSignal | undefined;
    let kills = 0;
    provider.create = async (spec, ctx) => {
      const handle = await baseCreate(spec, ctx);
      return {
        ...handle,
        exec: (cmd: string, o: ExecOptions, c: CallContext) => {
          seen = c.signal;
          const inner = handle.exec(cmd, o, c);
          return {
            ...inner,
            kill: async () => {
              kills++;
              await inner.kill();
            },
          };
        },
      };
    };
    const { client } = await connect({ provider });
    const id = await create(client);
    const ac = new AbortController();
    const req = client.callTool(
      {
        arguments: { command: "sleep 60", sandboxId: id },
        name: "sbox_exec",
      },
      undefined,
      { signal: ac.signal }
    );
    await expect.poll(() => seen).toBeDefined();
    ac.abort();
    await expect(req).rejects.toThrow();
    await expect.poll(() => kills).toBe(1);
    expect(seen?.aborted).toBe(true);
  });

  it("kills the process when sbox_process_start is cancelled mid-spawn", async () => {
    const provider = memory();
    const baseCreate = provider.create.bind(provider);
    let spawnSeen = false;
    let kills = 0;
    provider.create = async (spec, ctx) => {
      const handle = await baseCreate(spec, ctx);
      return {
        ...handle,
        // A provider that ignores ExecOptions.signal and resolves late:
        // the request signal must still stop the returned process.
        spawn: (cmd: string, o: ExecOptions, c: CallContext) =>
          new Promise<DriverProcess>((resolve) => {
            spawnSeen = true;
            c.signal?.addEventListener(
              "abort",
              () => {
                const inner = handle.spawn?.(cmd, o, c) as DriverProcess;
                resolve({
                  ...inner,
                  kill: async () => {
                    kills++;
                  },
                });
              },
              { once: true }
            );
          }),
      };
    };
    const { client } = await connect({ provider });
    const id = await create(client);
    const ac = new AbortController();
    const req = client.callTool(
      {
        arguments: { command: "sleep 60", sandboxId: id },
        name: "sbox_process_start",
      },
      undefined,
      { signal: ac.signal }
    );
    await expect.poll(() => spawnSeen).toBe(true);
    ac.abort();
    await expect(req).rejects.toThrow();
    await expect.poll(() => kills).toBe(1);
  });
});

describe("truncation", () => {
  it("keeps start and end with a marker", () => {
    const text = `${"a".repeat(500)}${"b".repeat(500)}`;
    const out = truncateOutput(text, 100);
    expect(out).toContain(TRUNCATION_MARKER);
    expect(out).toContain("900 of 1000 characters omitted");
    expect(out.startsWith("a".repeat(40))).toBe(true);
    expect(out.endsWith("b".repeat(60))).toBe(true);
  });

  it("leaves short output alone", () => {
    expect(truncateOutput("hi", 100)).toBe("hi");
  });

  it("truncates long command output end to end", async () => {
    const { client } = await connect({ limits: { outputChars: 50 } });
    const id = await create(client);
    await call(client, "sbox_fs_write", {
      content: "x".repeat(400),
      path: "/big.txt",
      sandboxId: id,
    });
    const exec = await call(client, "sbox_exec", {
      command: "cat /big.txt",
      sandboxId: id,
    });
    expect(exec.text).toContain(
      `${TRUNCATION_MARKER}: 350 of 400 characters omitted]`
    );
    const read = await call(client, "sbox_fs_read", {
      path: "/big.txt",
      sandboxId: id,
    });
    expect(read.text).toContain(TRUNCATION_MARKER);
    expect(read.text.length).toBeLessThan(120);
  });
});
