/**
 * Writes the raw per-provider report that `scripts/live-report.mjs` merges and
 * publishes. The reports end up in a public branch, so nothing taken from an
 * error message is ever written: a crash is recorded as a fixed sentence plus
 * at most the error's class name or code.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ConformanceReport } from "../conformance/index.js";

export interface RawLiveReport {
  date: string;
  failed: number;
  failures: string[];
  notes: string;
  passed: number;
  provider: string;
  runUrl?: string;
  sdkVersion: string;
  skipped: number;
}

export const CRASH_FAILURE = "live suite crashed before producing a report";

const SAFE_TOKEN = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/u;

/** The error's `code` (string) or class name, only if it looks like an identifier. */
export function describeCrash(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const name = error instanceof Error ? error.name : undefined;
  for (const candidate of [code, name]) {
    if (typeof candidate === "string" && SAFE_TOKEN.test(candidate)) {
      return `${CRASH_FAILURE} (${candidate})`;
    }
  }
  return CRASH_FAILURE;
}

export function writeLiveReport(
  provider: string,
  report: ConformanceReport | null,
  fatalError: unknown,
  sdkVersion: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  const reportDir = env.SBOX_LIVE_REPORT_DIR;
  if (!reportDir) {
    return;
  }
  const date = env.SBOX_LIVE_DATE || new Date().toISOString().slice(0, 10);
  const runUrl = env.SBOX_LIVE_RUN_URL || undefined;
  let payload: RawLiveReport;
  if (report) {
    const failedChecks = report.checks.filter((c) => !c.ok);
    const skippedNames = report.skipped ?? [];
    payload = {
      date,
      failed: failedChecks.length,
      failures: failedChecks.map((c) => c.name),
      notes:
        skippedNames.length > 0
          ? `${skippedNames.length} skipped: ${skippedNames.join(", ")}`
          : "",
      passed: report.checks.filter((c) => c.ok).length,
      provider,
      ...(runUrl ? { runUrl } : {}),
      sdkVersion,
      skipped: skippedNames.length,
    };
  } else {
    payload = {
      date,
      failed: 1,
      failures: [describeCrash(fatalError)],
      notes: "",
      passed: 0,
      provider,
      ...(runUrl ? { runUrl } : {}),
      sdkVersion,
      skipped: 0,
    };
  }
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(
    join(reportDir, `${provider}.json`),
    `${JSON.stringify(payload, null, 2)}\n`
  );
}
