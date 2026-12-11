/**
 * Runs the example end to end (the same `tsx agent.ts` a reader runs) with
 * the scripted model and the memory provider, so it needs no key and no
 * network. A change to the AI SDK tool shape, the `ai()` plugin or the
 * approval policy fails here.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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

describe("coding-agent example", () => {
  it("runs `pnpm start` end to end", async () => {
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
    expect(stdout).toContain("call      sbox_fs_write");
    // The script ran in the sandbox and produced its file.
    expect(stdout).toContain(
      "result    wrote /work/out/greeting.txt | [exit 0]"
    );
    expect(stdout).toContain("result    hello from a sandbox");
    // The policy asked about `rm -rf`; with no TTY the answer is no.
    expect(stdout).toContain(
      'approval  sbox_exec {"command":"rm -rf /work"} -> denied'
    );
    expect(stdout).toContain("result    Approval denied for sbox_exec.");
    expect(stdout).toContain("Cleanup was not approved");
    expect(stdout).toContain("after: /work/out holds greeting.txt");
  }, 60_000);

  it("exports run() for in-process use", async () => {
    const { denied, text } = await run(() => null, OFFLINE);
    expect(denied).toBe(1);
    expect(text).toContain("hello from a sandbox");
  });
});
