#!/usr/bin/env node
/**
 * `sbox` CLI — diagnostics + a one-shot runner for the unified sandbox SDK.
 *
 * Every command lazy-imports only the provider it touches (and the vendor SDK
 * only when a sandbox is actually created), so the published `bin` never bundles
 * all provider SDKs. `caps`, `doctor` and `init` are fully offline; `exec` and
 * `list` talk to the real provider using credentials from the environment (or a
 * `.env` in the current directory).
 */
import { createRequire } from "node:module";
import { join } from "node:path";

import { ENV_OPTIONS, PROVIDER_ENV, PROVIDERS } from "./cli-registry.js";
import {
  checkCredentials,
  formatCommand,
  formatFiles,
  formatNext,
  INIT_DEFAULT_PROVIDER,
  InitError,
  initProviderIds,
  needsNoKey,
  parseInitArgs,
  scaffold,
} from "./init.js";
import type { InstallPlan } from "./init.js";
import type { CapabilityLevel } from "./internal/capabilities.js";
import type { SandboxProvider } from "./internal/types.js";

type ProviderFactory = (opts?: Record<string, unknown>) => SandboxProvider;

function optionsFromEnv(id: string): Record<string, unknown> {
  const opts: Record<string, unknown> = {};
  for (const [option, env] of Object.entries(ENV_OPTIONS[id] ?? {})) {
    let value = process.env[env];
    if (value === undefined || value === "") {
      continue;
    }
    // docker: DOCKER_HOST=unix:///path -> socketPath; tcp:// is handled by the adapter
    if (id === "docker" && option === "socketPath") {
      if (!value.startsWith("unix://")) {
        continue;
      }
      value = value.slice("unix://".length);
    }
    opts[option] = value;
  }
  return opts;
}

const LEVEL_SYMBOL: Record<CapabilityLevel, string> = {
  emulated: "◐",
  native: "●",
  unsupported: "○",
};

function write(s: string): void {
  process.stdout.write(`${s}\n`);
}

function writeErr(s: string): void {
  process.stderr.write(`${s}\n`);
}

function unknownProvider(id: string): number {
  writeErr(
    `sbox: unknown provider '${id}'. Known: ${Object.keys(PROVIDERS).join(", ")}`
  );
  return 1;
}

/** Import a built adapter module by id (cheap — vendor SDK stays lazy). */
async function importProvider(id: string): Promise<Record<string, unknown>> {
  return (await import(`./${id}/index.js`)) as Record<string, unknown>;
}

function printHelp(): void {
  write(
    [
      "sbox — one unified CLI for agent sandbox providers",
      "",
      "Usage:",
      "  sbox init [<provider>] [--dir <path>] [--yes] [--force] [--install]",
      "                                  write sandbox.ts, .env.example and scripts for a provider",
      "  sbox caps <provider>            print a provider's capability matrix",
      "  sbox doctor [<provider>]        validate node + provider SDK setup",
      "  sbox exec <provider> -- <cmd>   run one command in a fresh sandbox",
      "  sbox list <provider>            list a provider's live sandboxes",
      "  sbox verify <provider>          check credentials without creating a sandbox",
      "  sbox templates build <provider> <dir> [--name <alias>] [--force]",
      "                                  build <dir>/Dockerfile as a reusable template",
      "",
      `Providers: ${Object.keys(PROVIDERS).join(", ")}`,
      "",
      "Credentials are read from the environment, or from a .env in the current",
      "directory (e.g. E2B_API_KEY, DAYTONA_API_KEY, MODAL_TOKEN_ID/MODAL_TOKEN_SECRET;",
      "see each provider's docs). caps, doctor and init run fully offline; memory,",
      "docker and agentos need no credentials.",
    ].join("\n")
  );
}

async function cmdCaps(id: string | undefined): Promise<number> {
  if (!id) {
    writeErr("sbox: caps needs a provider, e.g. `sbox caps e2b`");
    return 1;
  }
  const meta = PROVIDERS[id];
  if (!meta) {
    return unknownProvider(id);
  }
  const mod = await importProvider(id);
  const capsKey =
    meta.caps in mod
      ? meta.caps
      : Object.keys(mod).find((k) => k.endsWith("_CAPS"));
  const map = (capsKey ? mod[capsKey] : undefined) as
    | Record<string, CapabilityLevel>
    | undefined;
  if (!map) {
    writeErr(`sbox: '${id}' does not export ${meta.caps}`);
    return 1;
  }
  const names = Object.keys(map).toSorted();
  const width = Math.max(...names.map((n) => n.length));
  const counts: Record<CapabilityLevel, number> = {
    emulated: 0,
    native: 0,
    unsupported: 0,
  };
  write(`${id} capabilities\n`);
  for (const name of names) {
    const level = map[name];
    if (!level) {
      continue;
    }
    counts[level]++;
    write(`  ${LEVEL_SYMBOL[level]} ${name.padEnd(width)}  ${level}`);
  }
  write(
    `\n  ${counts.native} native · ${counts.emulated} emulated · ${counts.unsupported} unsupported`
  );
  return 0;
}

/** True when `pkg` resolves from the project in the current directory or from the CLI itself. */
function isInstalled(pkg: string): boolean {
  for (const from of [join(process.cwd(), "noop.js"), import.meta.url]) {
    try {
      createRequire(from).resolve(pkg);
      return true;
    } catch (error) {
      // An ESM-only package has no "require" export, but it is installed.
      if (
        (error as NodeJS.ErrnoException).code ===
        "ERR_PACKAGE_PATH_NOT_EXPORTED"
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Fill unset variables from `.env` in the current directory. Never overrides, never prints. */
function loadDotEnv(): void {
  const load = (process as { loadEnvFile?: (path?: string) => void })
    .loadEnvFile;
  if (typeof load !== "function") {
    return;
  }
  try {
    load.call(process, ".env");
  } catch {
    // no .env here, or it is unreadable: the shell environment still applies
  }
}

async function cmdDoctor(id: string | undefined): Promise<number> {
  let ok = true;
  write("sbox doctor\n");

  const major = Number(process.versions.node.split(".")[0]);
  const nodeOk = major >= 20;
  ok &&= nodeOk;
  write(
    `  ${nodeOk ? "✔" : "✖"} node ${process.versions.node}${
      nodeOk ? "" : " (requires >= 20)"
    }`
  );

  if (id) {
    const meta = PROVIDERS[id];
    if (!meta) {
      return unknownProvider(id);
    }
    if (meta.pkg) {
      const installed = isInstalled(meta.pkg);
      ok &&= installed;
      write(
        installed
          ? `  ✔ provider SDK '${meta.pkg}' is installed`
          : `  ✖ provider SDK '${meta.pkg}' is missing — run: npm install ${meta.pkg}`
      );
    } else {
      write(`  ✔ ${id} needs no extra SDK (uses the platform REST API)`);
    }

    const creds = checkCredentials(id, process.env);
    if (creds?.ok) {
      write(`  ✔ credentials found (${creds.set.join(" + ")})`);
    } else if (creds) {
      ok = false;
      const sets = PROVIDER_ENV[id]?.credentials ?? [];
      write(
        sets.length === 1
          ? `  ✖ missing ${creds.missing[0]?.join(", ")} (set it in your shell or in .env, see .env.example)`
          : `  ✖ no credentials set, set one of: ${sets.map((set) => set.join(" + ")).join(", or ")}`
      );
    } else if (PROVIDER_ENV[id]) {
      write(`  ✔ ${id} needs no API key`);
    }
  }

  write(`\n  ${ok ? "all checks passed" : "some checks failed"}`);
  return ok ? 0 : 1;
}

async function withProvider(
  id: string,
  fn: (provider: SandboxProvider) => Promise<number>
): Promise<number> {
  const meta = PROVIDERS[id];
  if (!meta) {
    return unknownProvider(id);
  }
  const mod = await importProvider(id);
  const factory = mod[meta.factory] as ProviderFactory | undefined;
  if (!factory) {
    writeErr(`sbox: '${id}' does not export ${meta.factory}`);
    return 1;
  }
  return await fn(factory(optionsFromEnv(id)));
}

async function cmdExec(
  id: string | undefined,
  command: string
): Promise<number> {
  if (!(id && command)) {
    writeErr("sbox: usage: sbox exec <provider> -- <cmd>");
    return 1;
  }
  const { createSandboxClient } = await import("./index.js");
  return await withProvider(id, async (provider) => {
    const client = createSandboxClient({ provider });
    try {
      const sandbox = await client.create();
      try {
        const res = await sandbox.commands.run(command);
        if (res.stdout) {
          process.stdout.write(res.stdout);
        }
        if (res.stderr) {
          process.stderr.write(res.stderr);
        }
        return res.exitCode ?? 0;
      } finally {
        await sandbox.destroy();
      }
    } finally {
      await client.dispose();
    }
  });
}

async function cmdList(id: string | undefined): Promise<number> {
  if (!id) {
    writeErr("sbox: list needs a provider, e.g. `sbox list e2b`");
    return 1;
  }
  const { createSandboxClient } = await import("./index.js");
  return await withProvider(id, async (provider) => {
    const client = createSandboxClient({ provider });
    try {
      let n = 0;
      for await (const info of client.list()) {
        n++;
        const state = info.state ? ` [${info.state}]` : "";
        write(`${info.id}${state}`);
      }
      if (n === 0) {
        write("(no sandboxes)");
      }
      return 0;
    } finally {
      await client.dispose();
    }
  });
}

async function cmdVerify(id: string | undefined): Promise<number> {
  if (!id) {
    writeErr("sbox: verify needs a provider, e.g. `sbox verify e2b`");
    return 1;
  }
  const { createSandboxClient } = await import("./index.js");
  return await withProvider(id, async (provider) => {
    const client = createSandboxClient({ provider });
    try {
      const res = await client.verify();
      if (res.ok) {
        write(
          `✔ ${id} credentials work${res.account ? ` (${res.account})` : ""}`
        );
        return 0;
      }
      writeErr(`✖ ${id}: ${res.error.message}`);
      return 1;
    } finally {
      await client.dispose();
    }
  });
}

async function cmdTemplatesBuild(rest: string[]): Promise<number> {
  const [sub, id, dir] = rest;
  if (sub !== "build" || !id || !dir) {
    writeErr(
      "sbox: usage: sbox templates build <provider> <dir> [--name <alias>] [--force]"
    );
    return 1;
  }
  const nameIdx = rest.indexOf("--name");
  const name = nameIdx === -1 ? undefined : rest[nameIdx + 1];
  const force = rest.includes("--force");
  const { readFile } = await import("node:fs/promises");
  const { join, resolve } = await import("node:path");
  const root = resolve(dir);
  const dockerfile = await readFile(join(root, "Dockerfile"), "utf-8");
  const { createSandboxClient } = await import("./index.js");
  return await withProvider(id, async (provider) => {
    const client = createSandboxClient({ provider });
    try {
      if (!client.templates) {
        writeErr(`sbox: ${id} cannot build templates`);
        return 1;
      }
      const ref = await client.templates.build(
        { name, source: { context: root, dockerfile } },
        {
          force,
          onEvent: (e) => {
            if (e.type === "log") {
              process.stderr.write(`${e.line.replace(/\n$/, "")}\n`);
            } else {
              writeErr(`[${e.status}]${e.message ? ` ${e.message}` : ""}`);
            }
          },
        }
      );
      write(ref.id);
      return 0;
    } finally {
      await client.dispose();
    }
  });
}

async function askQuestion(
  rl: { question: (q: string) => Promise<string> },
  prompt: string
): Promise<string> {
  try {
    return (await rl.question(prompt)).trim();
  } catch {
    // stdin closed (Ctrl-D): treat as an empty answer, which picks the default
    return "";
  }
}

async function pickProvider(rl: {
  question: (q: string) => Promise<string>;
}): Promise<string> {
  const ids = initProviderIds();
  write("sbox init\n");
  write(
    "Pick a provider. memory and the ones marked (no key) need no API key.\n"
  );
  for (const [i, id] of ids.entries()) {
    const tags = [
      needsNoKey(id) ? "no key" : "",
      id === INIT_DEFAULT_PROVIDER ? "default" : "",
    ].filter(Boolean);
    write(
      `  ${String(i + 1).padStart(2)}) ${id}${tags.length ? `  (${tags.join(", ")})` : ""}`
    );
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = (
      await askQuestion(rl, `\nProvider [${INIT_DEFAULT_PROVIDER}]: `)
    ).toLowerCase();
    if (!answer) {
      return INIT_DEFAULT_PROVIDER;
    }
    const chosen = /^\d+$/.test(answer) ? ids[Number(answer) - 1] : answer;
    if (chosen && ids.includes(chosen)) {
      return chosen;
    }
    writeErr(`  '${answer}' is not in the list. Enter a number or an id.`);
  }
  throw new InitError("no valid provider chosen");
}

async function runInstall(plan: InstallPlan, cwd: string): Promise<number> {
  const { spawn } = await import("node:child_process");
  return await new Promise<number>((resolve) => {
    const child = spawn(plan.command, plan.args, {
      cwd,
      shell: process.platform === "win32",
      stdio: "inherit",
    });
    child.on("error", (error) => {
      writeErr(`sbox: could not run ${plan.command}: ${error.message}`);
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function cmdInit(rest: string[]): Promise<number> {
  const args = parseInitArgs(rest);
  if ("error" in args) {
    writeErr(`sbox: ${args.error}`);
    return 1;
  }
  const interactive =
    !args.yes && Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive
    ? (await import("node:readline/promises")).createInterface({
        input: process.stdin,
        output: process.stdout,
      })
    : null;
  try {
    const provider =
      args.provider ?? (rl ? await pickProvider(rl) : INIT_DEFAULT_PROVIDER);
    const dir = args.dir ?? process.cwd();
    const result = await scaffold({ dir, force: args.force, provider });
    write(`${rl && !args.provider ? "\n" : ""}${formatFiles(result)}\n`);

    let installed = false;
    if (result.install) {
      const command = formatCommand(result.install);
      const run =
        args.install ??
        (rl
          ? ["", "y", "yes"].includes(
              (
                await askQuestion(rl, `Run \`${command}\` now? [Y/n] `)
              ).toLowerCase()
            )
          : false);
      if (run) {
        write(`$ ${command}`);
        installed = (await runInstall(result.install, result.dir)) === 0;
        if (!installed) {
          writeErr(
            `sbox: \`${command}\` failed. Run it yourself, then continue below.`
          );
        }
      }
    }
    write(`\n${formatNext(result, { installed })}`);
    return 0;
  } catch (error) {
    if (error instanceof InitError) {
      writeErr(`sbox: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    rl?.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return 0;
  }

  if (cmd !== "caps" && cmd !== "init") {
    loadDotEnv();
  }

  switch (cmd) {
    case "init":
      return await cmdInit(rest);
    case "caps":
      return await cmdCaps(rest[0]);
    case "doctor": {
      const flag = rest.indexOf("--provider");
      const id = flag === -1 ? rest[0] : rest[flag + 1];
      return await cmdDoctor(id);
    }
    case "exec": {
      const sep = rest.indexOf("--");
      const command = (sep === -1 ? rest.slice(1) : rest.slice(sep + 1)).join(
        " "
      );
      return await cmdExec(rest[0], command);
    }
    case "list":
      return await cmdList(rest[0]);
    case "verify":
      return await cmdVerify(rest[0]);
    case "templates":
      return await cmdTemplatesBuild(rest);
    default:
      writeErr(`sbox: unknown command '${cmd}'. Try \`sbox help\`.`);
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(`sbox: ${message}`);
    process.exit(1);
  });
