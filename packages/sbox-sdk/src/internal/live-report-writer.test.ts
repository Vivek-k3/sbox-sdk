import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ConformanceReport } from "../conformance/index.js";
import {
  CRASH_FAILURE,
  describeCrash,
  writeLiveReport,
} from "./live-report-writer.js";
import type { RawLiveReport } from "./live-report-writer.js";

const dirs: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "sbox-live-writer-"));
  dirs.push(dir);
  return dir;
};
const readReport = (dir: string, provider: string): RawLiveReport =>
  JSON.parse(
    readFileSync(join(dir, `${provider}.json`), "utf-8")
  ) as RawLiveReport;

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe("writeLiveReport", () => {
  it("does nothing without SBOX_LIVE_REPORT_DIR", () => {
    expect(() =>
      writeLiveReport("e2b", null, new Error("x"), "1.0.0", {})
    ).not.toThrow();
  });

  it("records check names, counts and skipped notes for a finished run", () => {
    const dir = makeDir();
    const report: ConformanceReport = {
      checks: [
        { name: "exec: echo buffered", ms: 1, ok: true },
        {
          error: "boom",
          name: "files: list shows written file",
          ms: 2,
          ok: false,
        },
      ],
      passed: false,
      provider: "e2b",
      skipped: ["fork: clone sees parent files"],
    };
    writeLiveReport("e2b", report, undefined, "1.2.3", {
      SBOX_LIVE_DATE: "2027-01-02",
      SBOX_LIVE_REPORT_DIR: dir,
      SBOX_LIVE_RUN_URL: "https://github.com/Vivek-k3/sbox-sdk/actions/runs/7",
    });
    const out = readReport(dir, "e2b");
    expect(out).toMatchObject({
      date: "2027-01-02",
      failed: 1,
      failures: ["files: list shows written file"],
      passed: 1,
      sdkVersion: "1.2.3",
      skipped: 1,
    });
    expect(out.notes).toContain("fork: clone sees parent files");
    expect(JSON.stringify(out)).not.toContain("boom");
  });

  it("crash path publishes a fixed string plus the error class only", () => {
    const dir = makeDir();
    const secret = "sk_live_0123456789abcdef";
    const error = new TypeError(`fetch failed for key ${secret}`);
    writeLiveReport("modal", null, error, "1.2.3", {
      SBOX_LIVE_DATE: "2027-01-02",
      SBOX_LIVE_REPORT_DIR: dir,
    });
    const text = readFileSync(join(dir, "modal.json"), "utf-8");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("fetch failed");
    const out = JSON.parse(text) as RawLiveReport;
    expect(out.failed).toBe(1);
    expect(out.failures).toEqual([`${CRASH_FAILURE} (TypeError)`]);
  });
});

describe("describeCrash", () => {
  it("prefers a string code and ignores non-identifier values", () => {
    const coded = Object.assign(new Error("secret text"), { code: "Timeout" });
    expect(describeCrash(coded)).toBe(`${CRASH_FAILURE} (Timeout)`);
    const weird = Object.assign(new Error("x"), { code: "key=abc def" });
    expect(describeCrash(weird)).toBe(`${CRASH_FAILURE} (Error)`);
    expect(describeCrash("a plain string with sk_live_123")).toBe(
      CRASH_FAILURE
    );
    expect(describeCrash(undefined)).toBe(CRASH_FAILURE);
  });
});
