#!/usr/bin/env node
/**
 * Merges a raw `test:live` provider report with the previous `live-results`
 * report and the static baseline in `src/live/verified.json`, preserving
 * `lastVerified` and `failingSince` across failures.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Fixed sentences the runner and the workflow may publish for a crashed run. */
export const CRASH_FAILURE = "live suite crashed before producing a report";
export const NO_REPORT_FAILURE =
  "live suite failed or timed out before producing a report";

const CHECK_GROUPS =
  "caps|client|contract|exec|files|fork|lifecycle|metrics|network|ports|pty|snapshots|templates|verify";
const CHECK_NAME = new RegExp(
  `^(?:${CHECK_GROUPS}): [A-Za-z0-9 ()/,.:'$_>=+-]{1,100}$`,
  "u"
);
const CRASH_NAME = new RegExp(
  `^(?:${CRASH_FAILURE}(?: \\([A-Za-z][A-Za-z0-9_.-]{0,39}\\))?|${NO_REPORT_FAILURE})$`,
  "u"
);
const RUN_URL =
  /^https:\/\/github\.com\/Vivek-k3\/sbox-sdk\/actions\/runs\/\d+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_FAILURES = 50;
const MAX_FAILURE_LEN = 120;
const MAX_NOTES_LEN = 300;
const MIN_SECRET_LEN = 6;

/** Strip every environment value that is long enough to be a secret. */
export const redactSecrets = (text, env = process.env) => {
  let out = text;
  for (const val of Object.values(env)) {
    if (typeof val === "string" && val.length >= MIN_SECRET_LEN) {
      out = out.split(val).join("[redacted]");
    }
  }
  return out;
};

const cleanFailures = (list, env) => {
  if (!Array.isArray(list)) {
    return [];
  }
  const out = [];
  for (const entry of list) {
    if (typeof entry !== "string") {
      continue;
    }
    if (!(CHECK_NAME.test(entry) || CRASH_NAME.test(entry))) {
      continue;
    }
    const text = redactSecrets(entry.slice(0, MAX_FAILURE_LEN), env);
    if (!out.includes(text)) {
      out.push(text);
    }
    if (out.length >= MAX_FAILURES) {
      break;
    }
  }
  return out;
};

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
  current: rawCurrent,
  previous = null,
  staticFallback = null,
  env = process.env,
}) => {
  const current = {
    ...rawCurrent,
    date:
      typeof rawCurrent.date === "string" && DATE.test(rawCurrent.date)
        ? rawCurrent.date
        : null,
  };
  const failed = Number(current.failed ?? 0);
  const failures = cleanFailures(current.failures, env);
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
    notes:
      typeof current.notes === "string"
        ? redactSecrets(current.notes.slice(0, MAX_NOTES_LEN), env)
        : "",
    passed: Number(current.passed ?? 0),
    provider: current.provider,
    ...(typeof current.runUrl === "string" && RUN_URL.test(current.runUrl)
      ? { runUrl: current.runUrl }
      : {}),
    sdkVersion:
      typeof current.sdkVersion === "string" ? current.sdkVersion : null,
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
    failures: [args["failure-reason"] || NO_REPORT_FAILURE],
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
