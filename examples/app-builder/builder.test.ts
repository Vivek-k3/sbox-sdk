/**
 * Runs the example end to end (the same `tsx agent.ts` a reader runs) with
 * the scripted model and the memory provider, so it needs no key and no
 * network. memory has ports, so the run ends with a preview URL; a provider
 * without ports takes the "no ports" path instead. A change to the AI SDK
 * tool shape, the `ai()` plugin or the approval policy fails here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { SandboxProvider } from "sbox-sdk";
import { memory } from "sbox-sdk/memory";
import { describe, expect, it } from "vitest";

import { run } from "./agent.js";

const execFileAsync = promisify(execFile);
const dir = import.meta.dirname;

/** Offline whatever the developer's shell exports. */
const OFFLINE = {
  ANTHROPIC_API_KEY: "",
  OPENAI_API_KEY: "",
  SBOX_PROVIDER: "",
};

describe("app-builder example", () => {
  it("runs `pnpm start` end to end and prints a preview URL", async () => {
    const { stdout } = await execFileAsync(
      "pnpm",
      ["exec", "tsx", "agent.ts"],
      {
        cwd: dir,
        encoding: "utf-8",
        env: { ...process.env, ...OFFLINE },
        timeout: 60_000,
      }
    );
    expect(stdout).toContain("model: scripted (offline, no key)");
    expect(stdout).toContain("ports: supported");
    expect(stdout).toContain("call      sbox_fs_write /tmp/app/server.js");
    // The privileged tool went through the approver before it ran.
    expect(stdout).toContain(
      'approval  sbox_expose_port {"port":3000} -> approved'
    );
    expect(stdout).toContain(
      "result    Exposed port 3000 at https://3000-mem_1.memory.local"
    );
    expect(stdout).toContain("preview URL: https://3000-mem_1.memory.local");
  }, 60_000);

  it("exports run() and asks the approver before exposing the port", async () => {
    const { approved, previewUrl, text } = await run(() => null, OFFLINE);
    expect(approved).toEqual(["sbox_expose_port"]);
    expect(previewUrl).toBe("https://3000-mem_1.memory.local");
    expect(text).toContain(previewUrl);
  });

  it("says so when the provider has no ports", async () => {
    const base = memory();
    const noPorts: SandboxProvider = {
      ...base,
      capabilities: {
        ...base.capabilities,
        exposePort: "unsupported",
        privatePreview: "unsupported",
      },
    };
    const lines: string[] = [];
    const { approved, previewUrl, text } = await run(
      (line) => lines.push(line),
      OFFLINE,
      noPorts
    );
    expect(previewUrl).toBeUndefined();
    // The tool is never offered, so nothing asks for approval.
    expect(approved).toEqual([]);
    expect(lines.join("\n")).not.toContain("sbox_expose_port");
    expect(lines).toContain("ports: not supported by this provider");
    expect(lines).toContain(
      "preview URL: none. This provider has no ports; use one that does (e2b, daytona, ...)."
    );
    expect(text).toContain("this provider has no ports");
  });
});
