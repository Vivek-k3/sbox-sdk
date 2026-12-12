import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const pkgRoot = join(import.meta.dirname, "..", "..");
const scriptPath = join(pkgRoot, "scripts", "live-report.mjs");

interface Report {
  date: string;
  failed: number;
  failingSince: string | null;
  failures: string[];
  lastVerified: string | null;
  notes: string;
  passed: number;
  provider: string;
  runUrl?: string;
  sdkVersion: string;
  skipped: number;
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sbox-live-report-"));
  tempDirs.push(dir);
  return dir;
}

function runMerge(args: string[]): void {
  execFileSync("node", [scriptPath, ...args], { stdio: "pipe" });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe("live-report merge script", () => {
  it("records a passing run with lastVerified and clears failingSince", () => {
    const dir = makeTempDir();
    const input = join(dir, "raw.json");
    const prev = join(dir, "prev.json");
    const out = join(dir, "out.json");
    const hist = join(dir, "history", "2027-01-02", "e2b.json");

    writeFileSync(
      prev,
      JSON.stringify({
        date: "2026-12-26",
        failed: 1,
        failingSince: "2026-12-19",
        failures: ["exec: kill()"],
        lastVerified: "2026-12-12",
        passed: 40,
        provider: "e2b",
        sdkVersion: "0.2.7",
        skipped: 0,
      })
    );
    writeFileSync(
      input,
      JSON.stringify({
        date: "2027-01-02",
        failed: 0,
        failures: [],
        notes: "",
        passed: 41,
        provider: "e2b",
        runUrl: "https://github.com/Vivek-k3/sbox-sdk/actions/runs/42",
        sdkVersion: "0.2.8",
        skipped: 0,
      })
    );

    runMerge([
      "--input",
      input,
      "--previous",
      prev,
      "--out",
      out,
      "--history-out",
      hist,
    ]);

    const merged = JSON.parse(readFileSync(out, "utf-8")) as Report;
    expect(merged.lastVerified).toBe("2027-01-02");
    expect(merged.failingSince).toBeNull();
    expect(merged.failed).toBe(0);
    expect(merged.failures).toEqual([]);
    expect(merged.runUrl).toBe(
      "https://github.com/Vivek-k3/sbox-sdk/actions/runs/42"
    );
    expect(JSON.parse(readFileSync(hist, "utf-8"))).toEqual(merged);
  });

  it("preserves lastVerified from verified.json on first failure", () => {
    const dir = makeTempDir();
    const input = join(dir, "raw.json");
    const out = join(dir, "out.json");

    writeFileSync(
      input,
      JSON.stringify({
        date: "2026-12-19",
        failed: 1,
        failures: ["files: 5 MB binary round trip"],
        notes: "",
        passed: 40,
        provider: "e2b",
        sdkVersion: "0.2.7",
        skipped: 0,
      })
    );

    runMerge(["--input", input, "--out", out]);

    const merged = JSON.parse(readFileSync(out, "utf-8")) as Report;
    expect(merged.lastVerified).toBe("2026-12-12");
    expect(merged.failingSince).toBe("2026-12-19");
    expect(merged.failures).toEqual(["files: 5 MB binary round trip"]);
  });

  it("keeps the earliest failingSince and lastVerified across consecutive failures", () => {
    const dir = makeTempDir();
    const input = join(dir, "raw.json");
    const prev = join(dir, "prev.json");
    const out = join(dir, "out.json");

    writeFileSync(
      prev,
      JSON.stringify({
        date: "2026-12-19",
        failed: 1,
        failingSince: "2026-12-19",
        failures: ["exec: kill()"],
        lastVerified: "2026-12-12",
        passed: 40,
        provider: "e2b",
        sdkVersion: "0.2.7",
        skipped: 0,
      })
    );
    writeFileSync(
      input,
      JSON.stringify({
        date: "2026-12-26",
        failed: 2,
        failures: ["exec: kill()", "pty: echo"],
        notes: "",
        passed: 39,
        provider: "e2b",
        sdkVersion: "0.2.7",
        skipped: 0,
      })
    );

    runMerge(["--input", input, "--previous", prev, "--out", out]);

    const merged = JSON.parse(readFileSync(out, "utf-8")) as Report;
    expect(merged.lastVerified).toBe("2026-12-12");
    expect(merged.failingSince).toBe("2026-12-19");
    expect(merged.failed).toBe(2);
    expect(merged.failures).toEqual(["exec: kill()", "pty: echo"]);
  });

  it("synthesizes a failure report when --input is missing (timeout/crash)", () => {
    const dir = makeTempDir();
    const out = join(dir, "out.json");

    runMerge([
      "--provider",
      "modal",
      "--input",
      join(dir, "missing.json"),
      "--date",
      "2026-12-19",
      "--out",
      out,
      "--failure-reason",
      "live suite timed out after 18m",
    ]);

    const merged = JSON.parse(readFileSync(out, "utf-8")) as Report;
    expect(merged.provider).toBe("modal");
    expect(merged.date).toBe("2026-12-19");
    expect(merged.lastVerified).toBe("2026-12-12");
    expect(merged.failingSince).toBe("2026-12-19");
    expect(merged.failed).toBe(1);
    expect(merged.failures).toEqual(["live suite timed out after 18m"]);
  });
});
