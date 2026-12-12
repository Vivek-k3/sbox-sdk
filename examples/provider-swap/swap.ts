import { setTimeout as delay } from "node:timers/promises";
/**
 * One script, every provider. `script()` below only touches the `Sandbox`
 * interface; the provider is picked once, outside it. By default it runs on
 * `memory()` and, when a Docker daemon answers, on `docker()` too, then
 * prints the results side by side.
 *
 * `SBOX_PROVIDER=e2b` (or a list: `SBOX_PROVIDER=memory,docker,e2b`) runs the
 * same script on the providers you name instead.
 */
import { pathToFileURL } from "node:url";

import { createSandboxClient } from "sbox-sdk";
import type { Sandbox, SandboxProvider } from "sbox-sdk";
import { docker } from "sbox-sdk/docker";
import { memory } from "sbox-sdk/memory";

import { loadProvider } from "./load-provider.js";

type Log = (line: string) => void;

/** The checks, in table order. Every value is a plain string. */
const CHECKS = [
  "echo",
  "exit code",
  "stderr",
  "env + cwd",
  "write, then cat",
  "list dir",
] as const;
type Results = Record<(typeof CHECKS)[number], string>;

/** The script. Nothing in here knows which provider it runs on. */
export const script = async (sandbox: Sandbox): Promise<Results> => {
  const dir = "/tmp/sbox-swap";
  await sandbox.files.write(`${dir}/note.txt`, "written by sbox");
  const echo = await sandbox.commands.run("echo hello");
  const exit = await sandbox.commands.run("sh -c 'exit 3'");
  const stderr = await sandbox.commands.run("echo oops >&2");
  const envCwd = await sandbox.commands.run("echo $GREETING; pwd", {
    cwd: dir,
    env: { GREETING: "hi" },
  });
  const cat = await sandbox.commands.run(`cat ${dir}/note.txt`);
  const entries = await sandbox.files.list(dir);
  return {
    echo: echo.stdout.trim(),
    "env + cwd": envCwd.stdout.trim().split("\n").join(" "),
    "exit code": String(exit.exitCode),
    "list dir": entries.map((e) => e.name).join(", "),
    stderr: stderr.stderr.trim(),
    "write, then cat": cat.stdout.trim(),
  };
};

const PROBE_TIMEOUT_MS = 5000;

/** memory always; docker when its daemon answers a ping. */
const localProviders = async (): Promise<Map<string, SandboxProvider>> => {
  const found = new Map<string, SandboxProvider>([["memory", memory()]]);
  const local = docker();
  // Bound the probe: verify() has no signal/timeout, so a stuck daemon ping
  // must not block the example forever. The timer is cancelled once the race
  // settles so it never holds the process open. The pending verify() request
  // itself cannot be cancelled; the entry point exits explicitly (see below).
  const timer = new AbortController();
  let ping: { ok: boolean };
  try {
    ping = await Promise.race([
      createSandboxClient({
        provider: local,
        telemetry: false,
      }).verify(),
      delay(PROBE_TIMEOUT_MS, undefined, { signal: timer.signal }).then(() => ({
        ok: false,
      })),
    ]);
  } finally {
    timer.abort();
  }
  if (ping.ok) {
    found.set("docker", local);
  }
  return found;
};

const chosenProviders = async (
  list: string
): Promise<Map<string, SandboxProvider>> => {
  const found = new Map<string, SandboxProvider>();
  const ids = list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) {
    throw new Error("SBOX_PROVIDER must name at least one provider");
  }
  for (const id of ids) {
    found.set(id, id === "memory" ? memory() : await loadProvider(id));
  }
  return found;
};

const table = (header: string[], rows: string[][]): string[] => {
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length))
  );
  const line = (cells: string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i] ?? 0))
      .join("  ")
      .trimEnd();
  return [
    line(header),
    line(widths.map((w) => "-".repeat(w))),
    ...rows.map(line),
  ];
};

export const run = async (
  log: Log,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ identical: boolean; providers: string[] }> => {
  const providers = env.SBOX_PROVIDER
    ? await chosenProviders(env.SBOX_PROVIDER)
    : await localProviders();
  const names = [...providers.keys()];
  log(`providers: ${names.join(", ")}`);

  const runs: { name: string; results: Results }[] = [];
  const timings: string[] = [];
  for (const [name, provider] of providers) {
    const client = createSandboxClient({ provider, telemetry: false });
    const started = Date.now();
    const sandbox = await client.create();
    const createMs = Date.now() - started;
    try {
      runs.push({ name, results: await script(sandbox) });
    } finally {
      await sandbox.destroy();
    }
    timings.push(`${name} ${createMs} ms`);
  }

  const [first] = runs;
  const identical = runs.every((r) =>
    CHECKS.every((c) => r.results[c] === first?.results[c])
  );
  log("");
  for (const row of table(
    ["check", ...names],
    CHECKS.map((c) => [c, ...runs.map((r) => r.results[c])])
  )) {
    log(row);
  }
  log("");
  log(`create time: ${timings.join(", ")}`);
  log(
    names.length > 1
      ? `results identical across ${names.length} providers: ${identical ? "yes" : "no"}`
      : "one provider found; start Docker or set SBOX_PROVIDER to compare"
  );
  return { identical, providers: names };
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { identical } = await run((line) => console.log(line));
    if (!identical) {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
  // A Docker daemon that accepts and never answers leaves the probe's socket
  // open (verify() takes no signal), which would keep the process alive.
  process.exit(process.exitCode ?? 0);
}
