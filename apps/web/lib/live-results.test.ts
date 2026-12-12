/** Covers the docs site's handling of `live-results` reports. */
import { describe, expect, it } from "vitest";

import { describeLiveVerification } from "./capabilities";
import type { LiveVerification } from "./capabilities";
import {
  isValidRemoteRecord,
  mergeLiveVerification,
} from "./live-results-core";

const record = (over: Partial<LiveVerification> = {}): LiveVerification => ({
  date: "2027-01-02",
  failed: 0,
  notes: "",
  passed: 41,
  sdkVersion: "0.2.8",
  skipped: 0,
  ...over,
});

describe("isValidRemoteRecord", () => {
  it("accepts a well-formed report", () => {
    expect(
      isValidRemoteRecord({
        ...record({ failed: 1, failures: ["exec: kill()"] }),
        failingSince: "2027-01-02",
        lastVerified: "2026-12-26",
        runUrl: "https://github.com/Vivek-k3/sbox-sdk/actions/runs/123",
      })
    ).toBe(true);
  });

  it.each([
    "data:text/html,<script>1</script>",
    "https://evil.example/Vivek-k3/sbox-sdk/actions/runs/1",
    "https://github.com/other/repo/actions/runs/1",
    "https://github.com/Vivek-k3/sbox-sdk/actions/runs/1/../../x",
    "https://github.com/Vivek-k3/sbox-sdk/actions/runs/abc",
  ])("rejects runUrl %s", (runUrl) => {
    expect(isValidRemoteRecord({ ...record(), runUrl })).toBe(false);
  });

  it("type-checks failed and failures", () => {
    expect(isValidRemoteRecord({ ...record(), failed: "1" })).toBe(false);
    expect(isValidRemoteRecord({ ...record(), failed: -1 })).toBe(false);
    expect(isValidRemoteRecord({ ...record(), failures: "exec: x" })).toBe(
      false
    );
    expect(isValidRemoteRecord({ ...record(), failures: [1, 2] })).toBe(false);
    expect(
      isValidRemoteRecord({ ...record(), failures: ["x".repeat(1000)] })
    ).toBe(false);
  });

  it("rejects non-objects and malformed dates", () => {
    expect(isValidRemoteRecord(null)).toBe(false);
    expect(isValidRemoteRecord([])).toBe(false);
    expect(isValidRemoteRecord({ ...record(), date: "yesterday" })).toBe(false);
  });
});

describe("mergeLiveVerification", () => {
  it("returns the static record when there is no remote record", () => {
    const base = record({ date: "2026-12-12" });
    expect(mergeLiveVerification(base, null)).toBe(base);
    expect(mergeLiveVerification(null, null)).toBeNull();
  });

  it("prefers the newer remote record", () => {
    const remote = record({ date: "2027-01-02" });
    expect(mergeLiveVerification(record({ date: "2026-12-12" }), remote)).toBe(
      remote
    );
  });

  it("keeps the static record when the remote one is older", () => {
    const base = record({ date: "2027-02-01" });
    expect(mergeLiveVerification(base, record({ date: "2027-01-02" }))).toBe(
      base
    );
  });

  it("fills lastVerified from a passing static record on a failing remote", () => {
    const merged = mergeLiveVerification(
      record({ date: "2026-12-12" }),
      record({ failed: 2, failures: ["exec: kill()"] })
    );
    expect(merged?.lastVerified).toBe("2026-12-12");
    expect(merged?.failed).toBe(2);
  });

  it("does not override a remote lastVerified", () => {
    const remote = record({ failed: 1, lastVerified: "2026-12-26" });
    expect(mergeLiveVerification(record({ date: "2026-12-12" }), remote)).toBe(
      remote
    );
  });
});

describe("describeLiveVerification", () => {
  it("describes a passing run", () => {
    expect(describeLiveVerification(record({ skipped: 2 }))).toBe(
      "verified live 2027-01-02 (41 checks passed, 2 skipped)"
    );
  });

  it("describes a failing run with last verified, failing since and names", () => {
    expect(
      describeLiveVerification(
        record({
          failed: 2,
          failingSince: "2026-12-26",
          failures: ["exec: kill()", "pty: echo"],
          lastVerified: "2026-12-19",
        })
      )
    ).toBe(
      "last verified 2026-12-19 · failing since 2026-12-26 (2 failed: exec: kill(), pty: echo)"
    );
  });

  it("falls back when a failing run has no history", () => {
    expect(describeLiveVerification(record({ failed: 1 }))).toBe(
      "no passing live run · failing since 2027-01-02 (1 failed)"
    );
    expect(describeLiveVerification(record({ date: null, failed: 1 }))).toBe(
      "no passing live run · failing since unknown (1 failed)"
    );
  });
});
