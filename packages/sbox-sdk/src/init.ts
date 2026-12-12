/**
 * `sbox init` — scaffold a runnable sandbox project for one provider.
 *
 * Everything here is plain file generation, so it can be tested against a temp
 * dir. Prompting and running the install command live in `cli.ts`.
 *
 * Safety rules: no secret value is ever written (every generated variable is
 * empty), `.env` is never created or touched, `.gitignore` only ever gains
 * lines, and any other existing file is left alone unless `force` is set.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

import { ENV_OPTIONS, PROVIDER_ENV, PROVIDERS } from "./cli-registry.js";
import type { ProviderEnv } from "./cli-registry.js";

export const INIT_DEFAULT_PROVIDER = "memory";

/** Providers `sbox init` cannot scaffold, with the reason shown to the user. */
const UNSUPPORTED: Record<string, string> = {
  cloudflare:
    "cloudflare runs inside a Worker, not a Node script. See https://www.sbox-sdk.dev/adapters/cloudflare",
};

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface InitArgs {
  dir?: string;
  force: boolean;
  /** `true` for --install, `false` for --no-install, `undefined` to ask. */
  install: boolean | undefined;
  provider?: string;
  yes: boolean;
}

export interface InitEntry {
  file: string;
  status: "created" | "overwritten" | "skipped" | "updated";
  /** Why it was skipped, or what was added. */
  detail?: string;
}

export interface InstallPlan {
  args: string[];
  command: string;
  /** Packages the command adds. */
  packages: string[];
}

export interface InitResult {
  /** Absolute project directory. */
  dir: string;
  entries: InitEntry[];
  /** Env var names the user has to fill in (primary credential set). */
  envToFill: string[];
  hasEnvExample: boolean;
  /** `null` when everything is already in package.json. */
  install: InstallPlan | null;
  provider: string;
  runCommand: string;
  sandboxFile: string;
  warnings: string[];
}

export class InitError extends Error {
  override name = "InitError";
}

const INIT_USAGE =
  "usage: sbox init [<provider>] [--provider <id>] [--dir <path>] [--yes] [--force] [--install | --no-install]";

export function isInitProvider(id: string): boolean {
  return Object.hasOwn(PROVIDER_ENV, id) && !Object.hasOwn(UNSUPPORTED, id);
}

export function unsupportedReason(id: string): string | undefined {
  return Object.hasOwn(UNSUPPORTED, id) ? UNSUPPORTED[id] : undefined;
}

/** True when the provider needs no API key (local or in-memory). */
export function needsNoKey(id: string): boolean {
  return (PROVIDER_ENV[id]?.credentials.length ?? 0) === 0;
}

/** Ids `sbox init` offers: memory first, then the no-key ones, then the rest. */
export function initProviderIds(): string[] {
  const ids = Object.keys(PROVIDER_ENV).filter(isInitProvider).toSorted();
  const rank = (id: string): number => {
    if (id === INIT_DEFAULT_PROVIDER) {
      return 0;
    }
    return needsNoKey(id) ? 1 : 2;
  };
  return ids.toSorted((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

export function parseInitArgs(args: string[]): InitArgs | { error: string } {
  const out: InitArgs = { force: false, install: undefined, yes: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const takesValue = arg === "--provider" || arg === "-p" || arg === "--dir";
    if (takesValue) {
      const value = args[++i];
      if (!value || value.startsWith("-")) {
        return { error: `${arg} needs a value. ${INIT_USAGE}` };
      }
      if (arg === "--dir") {
        out.dir = value;
      } else {
        out.provider = value;
      }
    } else if (arg === "--yes" || arg === "-y") {
      out.yes = true;
    } else if (arg === "--force") {
      out.force = true;
    } else if (arg === "--install") {
      out.install = true;
    } else if (arg === "--no-install") {
      out.install = false;
    } else if (arg.startsWith("-")) {
      return { error: `unknown option '${arg}'. ${INIT_USAGE}` };
    } else if (out.provider === undefined) {
      out.provider = arg;
    } else {
      return { error: `unexpected argument '${arg}'. ${INIT_USAGE}` };
    }
  }
  return out;
}

/** `[option, env]` pairs `sandbox.ts` passes to the factory, in file order. */
function factoryOptions(id: string): { env: string; option: string }[] {
  const spec = PROVIDER_ENV[id];
  if (!spec) {
    return [];
  }
  // No-key providers get a plain `provider()` call and no .env.example, so
  // sandbox.ts never reads a variable the user was not told about. (docker
  // reads DOCKER_HOST itself, in a different shape than its `socketPath`.)
  if (spec.credentials.length === 0) {
    return [];
  }
  const names = [...spec.credentials.flat(), ...(spec.optional ?? [])];
  const byEnv = new Map<string, string>();
  for (const [option, env] of Object.entries(ENV_OPTIONS[id] ?? {})) {
    byEnv.set(env, option);
  }
  const seen = new Set<string>();
  const out: { env: string; option: string }[] = [];
  for (const env of names) {
    const option = byEnv.get(env);
    if (option && !seen.has(env)) {
      seen.add(env);
      out.push({ env, option });
    }
  }
  return out;
}

export function renderSandbox(id: string): string {
  const meta = id === "memory" ? { factory: "memory" } : PROVIDERS[id];
  const spec = PROVIDER_ENV[id];
  if (!(meta && spec)) {
    throw new InitError(`unknown provider '${id}'`);
  }
  // A single credential set means every name in it is required, so assert it.
  const required = new Set(
    spec.credentials.length === 1 ? spec.credentials[0] : []
  );
  const opts = factoryOptions(id);
  const call =
    opts.length === 0
      ? `${meta.factory}()`
      : `${meta.factory}({\n${opts
          .map(
            (o) =>
              `    ${o.option}: process.env.${o.env}${required.has(o.env) ? "!" : ""},`
          )
          .join("\n")}\n  })`;
  return `${[
    'import { createSandboxClient } from "sbox-sdk";',
    `import { ${meta.factory} } from "sbox-sdk/${id}";`,
    "",
    "const client = createSandboxClient({",
    `  provider: ${call},`,
    "});",
    "",
    "const sandbox = await client.create();",
    "try {",
    '  const result = await sandbox.commands.run("echo hello from sbox-sdk");',
    "  console.log(result.stdout.trim());",
    "} finally {",
    "  await sandbox.destroy();",
    "  await client.dispose();",
    "}",
  ].join("\n")}\n`;
}

/** `null` when the provider reads nothing worth putting in a `.env`. */
export function renderEnvExample(id: string): string | null {
  const spec: ProviderEnv | undefined = PROVIDER_ENV[id];
  if (!spec || spec.credentials.length === 0) {
    return null;
  }
  const [primary = [], ...alternatives] = spec.credentials;
  const lines = [
    `# ${id}: copy this file to .env and fill in the values.`,
    "# Never commit .env.",
  ];
  if (spec.note) {
    lines.push(`# ${spec.note}`);
  }
  lines.push("", ...primary.map((name) => `${name}=`));
  if (alternatives.length > 0) {
    lines.push("", "# Or use one of these instead:");
    for (const set of alternatives) {
      lines.push(`# ${set.map((name) => `${name}=`).join("  ")}`);
    }
  }
  const optional = [...(spec.optional ?? []), ...(spec.selfRead ?? [])].filter(
    (name) => !spec.credentials.flat().includes(name)
  );
  if (optional.length > 0) {
    lines.push("", "# Optional:", ...optional.map((name) => `# ${name}=`));
  }
  return `${lines.join("\n")}\n`;
}

export function detectPackageManager(
  dir: string,
  userAgent = process.env.npm_config_user_agent ?? ""
): PackageManager {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) {
    return "pnpm";
  }
  if (existsSync(join(dir, "yarn.lock"))) {
    return "yarn";
  }
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) {
    return "bun";
  }
  if (existsSync(join(dir, "package-lock.json"))) {
    return "npm";
  }
  for (const pm of ["pnpm", "yarn", "bun"] as const) {
    if (userAgent.startsWith(`${pm}/`)) {
      return pm;
    }
  }
  return "npm";
}

export function installPlan(
  pm: PackageManager,
  packages: string[]
): InstallPlan | null {
  if (packages.length === 0) {
    return null;
  }
  const verb = pm === "npm" ? "install" : "add";
  return { args: [verb, ...packages], command: pm, packages };
}

export function formatCommand(plan: InstallPlan): string {
  return [plan.command, ...plan.args].join(" ");
}

type PackageJson = Record<string, unknown> & {
  scripts?: Record<string, string>;
};

function packageNameFor(dir: string): string {
  const name = basename(resolve(dir))
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/g, "-")
    .replaceAll(/^[._-]+|-+$/g, "");
  return name || "sbox-app";
}

function indentOf(text: string): string {
  return /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
}

function declaredDeps(pkg: PackageJson): Set<string> {
  const names = new Set<string>();
  for (const key of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ]) {
    const section = pkg[key];
    if (section && typeof section === "object") {
      for (const name of Object.keys(section)) {
        names.add(name);
      }
    }
  }
  return names;
}

async function writeFileSafe(
  path: string,
  content: string,
  force: boolean
): Promise<"created" | "overwritten" | "skipped"> {
  const existed = existsSync(path);
  if (existed && !force) {
    return "skipped";
  }
  try {
    await writeFile(path, content, { flag: force ? "w" : "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return "skipped";
    }
    throw error;
  }
  return existed ? "overwritten" : "created";
}

/** Order matters: the negation has to come after `.env.*`. */
const GITIGNORE_RULES = [".env", ".env.*", "!.env.example"];

/**
 * Make sure `.gitignore` keeps `.env` (and `.env.*`) out of git but lets
 * `.env.example` in. Never overwrites: a missing file is created, an existing
 * one only gets the rules appended, and one that already has all three is left
 * alone. Not tied to `--force`.
 */
async function ensureGitignore(path: string): Promise<InitEntry> {
  const file = ".gitignore";
  if (!existsSync(path)) {
    try {
      await writeFile(path, `${GITIGNORE_RULES.join("\n")}\n`, { flag: "wx" });
      return { file, status: "created" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
  const text = await readFile(path, "utf-8");
  const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()));
  if (GITIGNORE_RULES.every((rule) => lines.has(rule))) {
    return { detail: "already ignores .env", file, status: "skipped" };
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lead = text === "" || text.endsWith("\n") ? "" : eol;
  await writeFile(path, `${text}${lead}${GITIGNORE_RULES.join(eol)}${eol}`);
  return { detail: "added .env rules", file, status: "updated" };
}

export async function scaffold(opts: {
  dir: string;
  force?: boolean;
  packageManager?: PackageManager;
  provider: string;
}): Promise<InitResult> {
  const { provider } = opts;
  const force = opts.force ?? false;
  const reason = unsupportedReason(provider);
  if (reason) {
    throw new InitError(reason);
  }
  if (!isInitProvider(provider)) {
    throw new InitError(
      `unknown provider '${provider}'. Known: ${initProviderIds().join(", ")}`
    );
  }
  const dir = resolve(opts.dir);
  await mkdir(dir, { recursive: true });

  const entries: InitEntry[] = [];
  const warnings: string[] = [];
  const spec = PROVIDER_ENV[provider] as ProviderEnv;
  const envExample = renderEnvExample(provider);
  const secrets = spec.credentials.length > 0;

  // package.json first: its "type" decides whether sandbox.ts can use top-level await.
  const pkgPath = join(dir, "package.json");
  const sandboxScript = `npx tsx ${secrets ? "--env-file=.env " : ""}`;
  let pkg: PackageJson | null = null;
  let indent = "  ";
  let pkgIsNew = false;
  let pkgReadable = true;
  if (existsSync(pkgPath)) {
    const text = await readFile(pkgPath, "utf-8");
    try {
      pkg = JSON.parse(text) as PackageJson;
      indent = indentOf(text);
    } catch {
      pkgReadable = false;
      warnings.push(
        "package.json is not valid JSON, so scripts were not added and its dependencies were not checked."
      );
    }
  } else {
    pkgIsNew = true;
    pkg = {
      name: packageNameFor(dir),
      private: true,
      type: "module",
      scripts: {},
    };
  }

  // A project that is not "type": "module" gets .mts so tsx still runs it as ESM.
  const esm = pkg === null ? true : pkg.type === "module";
  const sandboxFile = esm ? "sandbox.ts" : "sandbox.mts";
  if (!esm && pkgReadable) {
    warnings.push(
      `package.json is not "type": "module", so the file is ${sandboxFile} and runs as ESM. sbox-sdk is ESM only.`
    );
  }
  const runCommand = `${sandboxScript}${sandboxFile}`;

  if (pkg) {
    const scripts = { ...pkg.scripts };
    const added: string[] = [];
    const wanted: Record<string, string> = { sandbox: runCommand };
    if (provider !== "memory") {
      wanted.doctor = `sbox doctor ${provider}`;
    }
    for (const [name, command] of Object.entries(wanted)) {
      if (scripts[name] === undefined) {
        scripts[name] = command;
        added.push(name);
      }
    }
    pkg.scripts = scripts;
    if (pkgIsNew) {
      await writeFile(pkgPath, `${JSON.stringify(pkg, null, indent)}\n`, {
        flag: "wx",
      });
      entries.push({ file: "package.json", status: "created" });
    } else if (added.length > 0) {
      await writeFile(pkgPath, `${JSON.stringify(pkg, null, indent)}\n`);
      entries.push({
        detail: `added scripts: ${added.join(", ")}`,
        file: "package.json",
        status: "updated",
      });
    } else {
      entries.push({
        detail: "scripts already present",
        file: "package.json",
        status: "skipped",
      });
    }
  }

  const sandboxStatus = await writeFileSafe(
    join(dir, sandboxFile),
    renderSandbox(provider),
    force
  );
  entries.push({
    detail: sandboxStatus === "skipped" ? "exists, use --force" : undefined,
    file: sandboxFile,
    status: sandboxStatus,
  });

  if (envExample) {
    const status = await writeFileSafe(
      join(dir, ".env.example"),
      envExample,
      force
    );
    entries.push({
      detail: status === "skipped" ? "exists, use --force" : undefined,
      file: ".env.example",
      status,
    });
    // A project that tells people to `cp .env.example .env` must also keep .env out of git.
    entries.push(await ensureGitignore(join(dir, ".gitignore")));
  }

  const declared = pkg ? declaredDeps(pkg) : new Set<string>();
  const packages = ["sbox-sdk"];
  const peer = PROVIDERS[provider]?.pkg;
  if (peer) {
    packages.push(peer);
  }
  const install = installPlan(
    opts.packageManager ?? detectPackageManager(dir),
    packages.filter((name) => !declared.has(name))
  );

  return {
    dir,
    entries,
    envToFill: spec.credentials[0] ?? [],
    hasEnvExample: envExample !== null,
    install,
    provider,
    runCommand,
    sandboxFile,
    warnings,
  };
}

/** Files written, skipped or updated, in the style of `sbox doctor`. */
export function formatFiles(result: InitResult): string {
  const lines = ["sbox init\n"];
  for (const entry of result.entries) {
    const mark = entry.status === "skipped" ? "-" : "✔";
    const detail = entry.detail ? ` (${entry.detail})` : "";
    lines.push(`  ${mark} ${entry.status} ${entry.file}${detail}`);
  }
  for (const warning of result.warnings) {
    lines.push(`  ! ${warning}`);
  }
  return lines.join("\n");
}

/** What to run next. `installed` drops the install step. */
export function formatNext(
  result: InitResult,
  opts: { installed?: boolean } = {}
): string {
  const steps: string[] = [];
  const cd = relative(process.cwd(), result.dir);
  if (cd) {
    steps.push(`cd ${cd}`);
  }
  if (result.install && !opts.installed) {
    steps.push(formatCommand(result.install));
  }
  if (result.hasEnvExample) {
    steps.push(
      `cp .env.example .env   # then set ${result.envToFill.join(", ")}`
    );
  }
  steps.push(result.runCommand);

  const lines = ["Next:", ...steps.map((step) => `  ${step}`)];
  if (result.hasEnvExample) {
    lines.push(
      "",
      ".gitignore keeps .env out of git. sbox never writes your keys."
    );
  }
  // `npx sbox` alone could fetch an unrelated npm package named "sbox".
  const doctor =
    result.provider === "memory"
      ? "npx sbox-sdk doctor"
      : `npx sbox-sdk doctor ${result.provider}`;
  lines.push("", `Check your setup any time: ${doctor}`);
  return lines.join("\n");
}

export function formatInit(
  result: InitResult,
  opts: { installed?: boolean } = {}
): string {
  return `${formatFiles(result)}\n\n${formatNext(result, opts)}`;
}

/**
 * Which credential set is complete in `env`? Used by `sbox doctor`. Returns the
 * names still missing from the closest set when none is complete.
 */
export function checkCredentials(
  id: string,
  env: Record<string, string | undefined>
): { ok: true; set: string[] } | { ok: false; missing: string[][] } | null {
  const spec = Object.hasOwn(PROVIDER_ENV, id) ? PROVIDER_ENV[id] : undefined;
  if (!spec || spec.credentials.length === 0) {
    return null;
  }
  const has = (name: string): boolean => Boolean(env[name]);
  const complete = spec.credentials.find((set) => set.every(has));
  if (complete) {
    return { ok: true, set: complete };
  }
  return {
    missing: spec.credentials.map((set) => set.filter((name) => !has(name))),
    ok: false,
  };
}
