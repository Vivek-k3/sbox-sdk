/**
 * Runs the example end to end (the same `tsx agent.ts` a reader runs) with
 * the scripted model and the offline provider (`memory()` plus the emulated
 * `node summarize.mjs`), so it needs no key, no network and no Docker. The
 * summary is checked against numbers worked out by hand from `sales.csv`, so
 * a wrong script or a broken tool fails here.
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

describe("data-analyst example", () => {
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
    expect(stdout).toContain("call      sbox_fs_write sales.csv");
    expect(stdout).toContain(
      "call      sbox_exec node summarize.mjs sales.csv summary.json"
    );
    // The script really ran in the sandbox.
    expect(stdout).toContain("result    summarized 8 rows [exit 0]");
    expect(stdout).toContain("call      sbox_fs_read summary.json");
    expect(stdout).toContain('"totalRevenue":1451');
  }, 60_000);

  it("reads back a summary that matches sales.csv", async () => {
    const { summary, text } = await run(() => null, OFFLINE);
    // 12*9.50 + 5*24 + 30*9.50 + 8*15.25 + 14*24 + 7*9.50 + 22*15.25 + 3*24
    expect(summary).toEqual({
      revenueByRegion: { east: 402.5, north: 234, south: 407, west: 407.5 },
      rows: 8,
      topProduct: { name: "gadget", revenue: 528 },
      totalRevenue: 1451,
      totalUnits: 101,
    });
    expect(text).toContain("read summary.json back");
  });

  it("refuses a real model with no SBOX_PROVIDER", async () => {
    await expect(
      run(() => null, { ...OFFLINE, OPENAI_API_KEY: "sk-fake" })
    ).rejects.toThrow(/SBOX_PROVIDER/u);
  });
});
