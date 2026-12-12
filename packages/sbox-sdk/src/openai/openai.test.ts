import { describe, expect, it } from "vitest";

import { ai } from "../ai/index.js";
import { createSandboxClient } from "../internal/client.js";
import type { Sandbox } from "../internal/types.js";
import { memory } from "../memory/index.js";
import { openaiAgents, toOpenAITools } from "./index.js";

async function makeSandbox(): Promise<Sandbox> {
  return createSandboxClient({ provider: memory() }).create();
}

const EXPECTED = [
  "sbox_exec",
  "sbox_expose_port",
  "sbox_fs_list",
  "sbox_fs_read",
  "sbox_fs_remove",
  "sbox_fs_write",
  "sbox_lifecycle",
  "sbox_snapshot",
  "sbox_set_egress",
];

// FunctionTool helpers (the Tool union only exposes some fields on FunctionTool).
const find = (tools: ReturnType<typeof toOpenAITools>, name: string): any =>
  tools.find((t) => t.name === name);

describe("toOpenAITools", () => {
  it("returns an array of strict function tools, capability-gated", async () => {
    const tools = toOpenAITools(await makeSandbox());
    expect(tools.map((t) => t.name).toSorted()).toEqual(
      [...EXPECTED].toSorted()
    );
    const exec = find(tools, "sbox_exec");
    expect(exec.type).toBe("function");
    expect(exec.strict).toBe(true);
    expect(exec.parameters.type).toBe("object");
    // optional zod fields are coerced to nullable+required for OpenAI strict mode
    expect(exec.parameters.required).toContain("cwd");
    expect(exec.parameters.additionalProperties).toBe(false);
  });

  it("wires native needsApproval from the policy", async () => {
    const tools = toOpenAITools(await makeSandbox());
    const remove = find(tools, "sbox_fs_remove");
    const read = find(tools, "sbox_fs_read");
    expect(await remove.needsApproval({}, { path: "/x" })).toBe(true); // destructive
    expect(await read.needsApproval({}, { path: "/x" })).toBe(false); // safe
  });

  it("invokes through the tool (fs round-trip)", async () => {
    const tools = toOpenAITools(await makeSandbox());
    const write = find(tools, "sbox_fs_write");
    const read = find(tools, "sbox_fs_read");
    await write.invoke(
      {},
      JSON.stringify({ content: "openai", path: "/tmp/o.txt" })
    );
    const out = await read.invoke({}, JSON.stringify({ path: "/tmp/o.txt" }));
    expect(out).toBe("openai");
  });
});

describe("toOpenAITools approval (native needsApproval)", () => {
  it("asks for destructive and privileged calls by default", async () => {
    const tools = toOpenAITools(await makeSandbox());
    expect(
      await find(tools, "sbox_fs_remove").needsApproval({}, { path: "/x" })
    ).toBe(true);
    expect(
      await find(tools, "sbox_expose_port").needsApproval({}, { port: 8080 })
    ).toBe(true);
    expect(
      await find(tools, "sbox_set_egress").needsApproval(
        {},
        { mode: "allow-all" }
      )
    ).toBe(true);
    expect(
      await find(tools, "sbox_lifecycle").needsApproval(
        {},
        { action: "setTimeout", ttlMs: 365 * 24 * 60 * 60 * 1000 }
      )
    ).toBe(true);
  });

  it("does not ask for tightening egress, a short TTL, reads, or exec", async () => {
    const tools = toOpenAITools(await makeSandbox());
    const asks = (name: string, input: unknown) =>
      find(tools, name).needsApproval({}, input);
    expect(await asks("sbox_set_egress", { mode: "block-all" })).toBe(false);
    expect(
      await asks("sbox_lifecycle", { action: "setTimeout", ttlMs: 60_000 })
    ).toBe(false);
    expect(await asks("sbox_fs_read", { path: "/x" })).toBe(false);
    expect(await asks("sbox_exec", { command: "ls" })).toBe(false);
  });

  it("deny mode refuses to run destructive and privileged calls", async () => {
    const sandbox = await makeSandbox();
    await sandbox.files.write("/work/keep.txt", "precious");
    const tools = toOpenAITools(sandbox, {
      policy: { defaults: { destructive: "deny", privileged: "deny" } },
    });
    const invoke = (name: string, input: unknown) =>
      find(tools, name).invoke({}, JSON.stringify(input));

    expect(
      String(
        await invoke("sbox_fs_remove", {
          path: "/work/keep.txt",
          recursive: null,
        })
      )
    ).toMatch(/Denied by policy/);
    expect(
      String(await invoke("sbox_expose_port", { port: 8080, private: null }))
    ).toMatch(/Denied by policy/);
    expect(await (await sandbox.files.read("/work/keep.txt")).text()).toBe(
      "precious"
    );
  });
});

describe("ai({ framework: openaiAgents() }) plugin", () => {
  it("shapes sandbox.tools as a tool array", async () => {
    const client = createSandboxClient({
      plugins: [ai({ framework: openaiAgents() })],
      provider: memory(),
    });
    const sandbox = await client.create();
    expect(Array.isArray(sandbox.tools)).toBe(true);
    expect(sandbox.tools.map((t) => t.name)).toContain("sbox_exec");
  });
});
