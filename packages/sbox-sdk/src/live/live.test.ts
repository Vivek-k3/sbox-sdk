/**
 * Live conformance runner: `pnpm test:live` (optionally `SBOX_LIVE=e2b,docker`).
 * Discovers every `src/<provider>/live.ts` and runs the full suite against the
 * real API for providers whose credentials are present. Sandboxes are tagged
 * with `sbox-conformance=<run id>` and destroyed at the end.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runConformance } from "../conformance/index.js";
import type { ConformanceReport } from "../conformance/index.js";
import type { LiveConfig } from "./types.js";

const pkgRoot = join(import.meta.dirname, "..", "..");
const sdkVersion = (
  JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8")) as {
    version: string;
  }
).version;

interface RawLiveReport {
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

function writeLiveReport(
  provider: string,
  report: ConformanceReport | null,
  fatalError?: unknown
): void {
  const reportDir = process.env.SBOX_LIVE_REPORT_DIR;
  if (!reportDir) {
    return;
  }
  const date =
    process.env.SBOX_LIVE_DATE || new Date().toISOString().slice(0, 10);
  const runUrl = process.env.SBOX_LIVE_RUN_URL || undefined;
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
    const msg =
      fatalError instanceof Error ? fatalError.message : String(fatalError);
    payload = {
      date,
      failed: 1,
      failures: [msg || "live suite crashed before producing a report"],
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

const modules = import.meta.glob<{
  live: LiveConfig;
  liveVariants?: LiveConfig[];
}>("../*/live.ts", {
  eager: true,
});
const only = process.env.SBOX_LIVE?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const configs = Object.values(modules)
  .flatMap((m) => [m.live, ...(m.liveVariants ?? [])])
  .filter((c) => !only || only.includes(c.name));

describe("live conformance", () => {
  if (configs.length === 0) {
    it.skip("no live providers selected", () => {});
  }
  for (const cfg of configs) {
    const missing = cfg.env.filter((k) => !process.env[k]);
    it.runIf(missing.length === 0)(
      `${cfg.name}${missing.length ? ` (missing ${missing.join(", ")})` : ""}`,
      async (ctx) => {
        if (cfg.available && !(await cfg.available())) {
          ctx.skip();
          return;
        }
        let report: ConformanceReport | null = null;
        let fatalError: unknown;
        try {
          const provider = await cfg.make();
          report = await runConformance(provider, {
            ...cfg.conformance,
            live: true,
            realTime: true,
            onCheck: (c) =>
              console.log(
                `[${cfg.name}] ${c.ok ? "ok  " : "FAIL"} ${c.name} (${c.ms}ms)${c.error ? ` — ${c.error}` : ""}`
              ),
          });
        } catch (error) {
          fatalError = error;
        }
        writeLiveReport(cfg.name, report, fatalError);
        if (fatalError !== undefined) {
          throw fatalError instanceof Error
            ? fatalError
            : new Error(String(fatalError));
        }
        const failed = (report?.checks ?? []).filter((c) => !c.ok);
        expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
      },
      15 * 60_000
    );
  }
});
