/**
 * Live conformance runner: `pnpm test:live` (optionally `SBOX_LIVE=e2b,docker`).
 * Discovers every `src/<provider>/live.ts` and runs the full suite against the
 * real API for providers whose credentials are present. Sandboxes are tagged
 * with `sbox-conformance=<run id>` and destroyed at the end.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runConformance } from "../conformance/index.js";
import type { ConformanceReport } from "../conformance/index.js";
import { writeLiveReport } from "../internal/live-report-writer.js";
import type { LiveConfig } from "./types.js";

const pkgRoot = join(import.meta.dirname, "..", "..");
const sdkVersion = (
  JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8")) as {
    version: string;
  }
).version;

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
            ...(process.env.SBOX_LIVE_TAG_PREFIX
              ? { tagPrefix: process.env.SBOX_LIVE_TAG_PREFIX }
              : {}),
            onCheck: (c) =>
              console.log(
                `[${cfg.name}] ${c.ok ? "ok  " : "FAIL"} ${c.name} (${c.ms}ms)${c.error ? ` — ${c.error}` : ""}`
              ),
          });
        } catch (error) {
          fatalError = error;
        }
        writeLiveReport(cfg.name, report, fatalError, sdkVersion);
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
