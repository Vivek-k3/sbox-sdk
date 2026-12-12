#!/usr/bin/env node
/**
 * Merges a raw `test:live` provider report with the previous `live-results`
 * report and the static baseline in `src/live/verified.json`, preserving
 * `lastVerified` and `failingSince` across failures.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const nonEmptyDate = (val) =>
  typeof val === "string" && val.length > 0 ? val : null;

const passedDate = (rec) => {
  if (!rec || Number(rec.failed ?? 0) > 0) {
    return null;
  }
  return nonEmptyDate(rec.date);
};

const resolveLastVerified = (previous, staticFallback) =>
  nonEmptyDate(previous?.lastVerified) ??
  passedDate(previous) ??
  passedDate(staticFallback) ??
  null;

const resolveFailingSince = (current, previous) => {
  if (previous && Number(previous.failed ?? 0) > 0) {
    return previous.failingSince ?? previous.date ?? current.date ?? null;
  }
  return current.date ?? null;
};

/**
 * Merge a freshly produced live run report with any previous `live-results`
 * entry and the static `verified.json` baseline.
 */
export const mergeLiveReport = ({
  current,
  previous = null,
  staticFallback = null,
}) => {
  const failed = Number(current.failed ?? 0);
  const failures = Array.isArray(current.failures) ? current.failures : [];
  const lastVerified =
    failed === 0
      ? (current.date ?? null)
      : resolveLastVerified(previous, staticFallback);
  const failingSince =
    failed === 0 ? null : resolveFailingSince(current, previous);

  return {
    date: current.date ?? null,
    failed,
    failingSince,
    failures,
    lastVerified,
    notes: typeof current.notes === "string" ? current.notes : "",
    passed: Number(current.passed ?? 0),
    provider: current.provider,
    ...(current.runUrl ? { runUrl: current.runUrl } : {}),
    sdkVersion: current.sdkVersion ?? null,
    skipped: Number(current.skipped ?? 0),
  };
};

const readJsonOrNull = (filePath) => {
  if (!filePath || !existsSync(filePath)) {
    return null;
  }
  return JSON.parse(readFileSync(filePath, "utf-8"));
};

const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key?.startsWith("--")) {
      continue;
    }
    const val = argv[i + 1];
    if (val && !val.startsWith("--")) {
      args[key.slice(2)] = val;
      i += 1;
    } else {
      args[key.slice(2)] = "true";
    }
  }
  return args;
};

const main = () => {
  const pkgRoot = join(import.meta.dirname, "..");
  const args = parseArgs(process.argv.slice(2));

  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
  const staticPath =
    args.static ?? join(pkgRoot, "src", "live", "verified.json");
  const staticData = readJsonOrNull(staticPath)?.verified ?? {};

  const raw = readJsonOrNull(args.input);
  const provider = args.provider ?? raw?.provider;
  if (!provider) {
    throw new Error(
      "--provider or an --input report with provider is required"
    );
  }
  if (!args.out) {
    throw new Error("--out path is required");
  }

  const current = raw ?? {
    date: args.date || new Date().toISOString().slice(0, 10),
    failed: 1,
    failures: [
      args["failure-reason"] ||
        "live suite failed or timed out before producing a report",
    ],
    notes: "",
    passed: 0,
    provider,
    ...(args["run-url"] ? { runUrl: args["run-url"] } : {}),
    sdkVersion: pkg.version,
    skipped: 0,
  };

  if (args["run-url"] && !current.runUrl) {
    current.runUrl = args["run-url"];
  }

  const previous = readJsonOrNull(args.previous);
  const staticFallback = staticData[provider] ?? null;
  const merged = mergeLiveReport({ current, previous, staticFallback });
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;

  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, serialized);
  if (args["history-out"]) {
    mkdirSync(dirname(args["history-out"]), { recursive: true });
    writeFileSync(args["history-out"], serialized);
  }
  console.log(
    `wrote ${args.out} (${provider}: passed=${merged.passed}, skipped=${merged.skipped}, failed=${merged.failed})`
  );
};

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  main();
}
