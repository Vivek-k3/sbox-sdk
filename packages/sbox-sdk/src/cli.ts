#!/usr/bin/env node
/**
 * `sbox` CLI — diagnostics + a one-shot runner for the unified sandbox SDK.
 *
 * Every command lazy-imports only the provider it touches (and the vendor SDK
 * only when a sandbox is actually created), so the published `bin` never bundles
 * all provider SDKs. `caps` and `doctor` are fully offline; `exec` and `list`
 * talk to the real provider using credentials from the environment.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { CapabilityLevel } from "./internal/capabilities.js";
import type { SandboxProvider } from "./internal/types.js";

type ProviderFactory = (opts?: Record<string, unknown>) => SandboxProvider;

interface ProviderMeta {
  /** Exported capability-map const, e.g. `E2B_CAPS`. */
  caps: string;
  /** Exported provider-factory, e.g. `e2b`. */
  factory: string;
  /** Vendor peer SDK to install, or `null` when the adapter is REST-only. */
  pkg: string | null;
}

/**
 * Factory option -> environment variable, per provider. The CLI builds the
 * factory options from these so `sbox verify e2b` just works with E2B_API_KEY
 * set. Kept in sync with each adapter's `live.ts`.
 */
const ENV_OPTIONS: Record<string, Record<string, string>> = {
  agent37: {
    apiKey: "AGENT37_API_KEY",
    instanceType: "AGENT37_INSTANCE_TYPE",
    region: "AGENT37_REGION",
  },
  "aws-lambda": {
    imageIdentifier: "AWS_LAMBDA_MICROVM_IMAGE_ARN",
    region: "AWS_REGION",
  },
  baseten: {
    apiKey: "BASETEN_API_KEY",
    teamId: "BASETEN_TEAM_ID",
    region: "BASETEN_REGION",
    image: "BASETEN_IMAGE",
    baseUrl: "BASETEN_BASE_URL",
  },
  beam: { token: "BEAM_TOKEN", workspaceId: "BEAM_WORKSPACE_ID" },
  blaxel: { apiKey: "BL_API_KEY", workspace: "BL_WORKSPACE" },
  buddy: {
    token: "BUDDY_TOKEN",
    workspace: "BUDDY_WORKSPACE",
    project: "BUDDY_PROJECT",
    region: "BUDDY_REGION",
    apiUrl: "BUDDY_API_URL",
  },
  codesandbox: { apiKey: "CSB_API_KEY" },
  daytona: { apiKey: "DAYTONA_API_KEY", target: "DAYTONA_TARGET" },
  docker: { socketPath: "DOCKER_HOST" },
  archil: {
    apiKey: "ARCHIL_API_KEY",
    region: "ARCHIL_REGION",
    baseUrl: "ARCHIL_BASE_URL",
  },
  microsandbox: { image: "MSB_IMAGE" },
  "microsandbox-cloud": {
    apiKey: "MSB_API_KEY",
    apiUrl: "MSB_API_URL",
    profile: "MSB_PROFILE",
    image: "MSB_IMAGE",
  },
  e2b: { apiKey: "E2B_API_KEY", domain: "E2B_DOMAIN" },
  fly: {
    apiToken: "FLY_API_TOKEN",
    appName: "FLY_APP_NAME",
    region: "FLY_REGION",
  },
  freestyle: { apiKey: "FREESTYLE_API_KEY", baseUrl: "FREESTYLE_BASE_URL" },
  luxor: { baseUrl: "LUXOR_API_ENDPOINT" },
  instabox: { apiKey: "INSTABOX_API_KEY", apiUrl: "INSTABOX_API_URL" },
  modal: {
    environment: "MODAL_ENVIRONMENT",
    tokenId: "MODAL_TOKEN_ID",
    tokenSecret: "MODAL_TOKEN_SECRET",
  },
  maritime: { apiKey: "MARITIME_API_KEY", baseUrl: "MARITIME_API_URL" },
  morph: { apiKey: "MORPH_API_KEY" },
  northflank: {
    projectId: "NORTHFLANK_PROJECT_ID",
    teamId: "NORTHFLANK_TEAM_ID",
    token: "NORTHFLANK_API_TOKEN",
  },
  railway: { environmentId: "RAILWAY_ENVIRONMENT_ID", token: "RAILWAY_TOKEN" },
  runloop: { apiKey: "RUNLOOP_API_KEY" },
  sprites: { baseURL: "SPRITES_BASE_URL", token: "SPRITES_TOKEN" },
  superserve: { apiKey: "SUPERSERVE_API_KEY", baseUrl: "SUPERSERVE_BASE_URL" },
  tensorlake: {
    apiKey: "TENSORLAKE_API_KEY",
    projectId: "TENSORLAKE_PROJECT_ID",
  },
  styne: { apiKey: "STYNE_API_KEY", region: "STYNE_REGION" },
  boxd: {
    apiKey: "BOXD_API_KEY",
    token: "BOXD_TOKEN",
    baseUrl: "BOXD_BASE_URL",
    region: "BOXD_REGION",
    org: "BOXD_ORG",
  },
  boat: { apiKey: "BOAT_API_KEY", baseUrl: "BOAT_API_BASE" },
  together: { apiKey: "TOGETHER_API_KEY", baseUrl: "TOGETHER_BASE_URL" },
  "upstash-box": {
    apiKey: "UPSTASH_BOX_API_KEY",
    baseUrl: "UPSTASH_BOX_BASE_URL",
  },
  vercel: {
    projectId: "VERCEL_PROJECT_ID",
    teamId: "VERCEL_TEAM_ID",
    token: "VERCEL_TOKEN",
  },
};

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

/** Registry of the network-backed adapters the CLI can drive by id. */
const PROVIDERS: Record<string, ProviderMeta> = {
  archil: { caps: "ARCHIL_CAPS", factory: "archil", pkg: "disk" },
  luxor: { caps: "LUXOR_CAPS", factory: "luxor", pkg: "@luxorai/sandbox" },
  buddy: {
    caps: "BUDDY_CAPS",
    factory: "buddy",
    pkg: "@buddy-works/sandbox-sdk",
  },
  baseten: {
    caps: "BASETEN_CAPS",
    factory: "baseten",
    pkg: "@basetenlabs/sandbox",
  },

  instabox: {
    caps: "INSTABOX_CAPS",
    factory: "instabox",
    pkg: "@insforge/instabox-sdk",
  },
  e2b: { caps: "E2B_CAPS", factory: "e2b", pkg: "@e2b/code-interpreter" },
  vercel: { caps: "VERCEL_CAPS", factory: "vercel", pkg: "@vercel/sandbox" },
  cloudflare: {
    caps: "CLOUDFLARE_CAPS",
    factory: "cloudflare",
    pkg: "@cloudflare/sandbox",
  },
  daytona: { caps: "DAYTONA_CAPS", factory: "daytona", pkg: "@daytona/sdk" },
  modal: { caps: "MODAL_CAPS", factory: "modal", pkg: "modal" },
  fly: { caps: "FLY_CAPS", factory: "fly", pkg: null },
  "aws-lambda": {
    caps: "AWS_LAMBDA_CAPS",
    factory: "awsLambda",
    pkg: "@aws-sdk/client-lambda-microvms",
  },
  northflank: {
    caps: "NORTHFLANK_CAPS",
    factory: "northflank",
    pkg: "@northflank/js-client",
  },
  runloop: {
    caps: "RUNLOOP_CAPS",
    factory: "runloop",
    pkg: "@runloop/api-client",
  },
  codesandbox: {
    caps: "CODESANDBOX_CAPS",
    factory: "codesandbox",
    pkg: "@codesandbox/sdk",
  },
  morph: { caps: "MORPH_CAPS", factory: "morph", pkg: "morphcloud" },
  blaxel: { caps: "BLAXEL_CAPS", factory: "blaxel", pkg: "@blaxel/core" },
  beam: { caps: "BEAM_CAPS", factory: "beam", pkg: "@beamcloud/beam-js" },
  railway: { caps: "RAILWAY_CAPS", factory: "railway", pkg: "railway" },
  boat: { caps: "BOAT_CAPS", factory: "boat", pkg: "@boatdev/sdk" },
  docker: { caps: "DOCKER_CAPS", factory: "docker", pkg: null },
  agentos: {
    caps: "AGENTOS_CAPS",
    factory: "agentos",
    pkg: "@rivet-dev/agentos-core",
  },
  microsandbox: {
    caps: "MICROSANDBOX_CAPS",
    factory: "microsandbox",
    pkg: "microsandbox",
  },
  "microsandbox-cloud": {
    caps: "MICROSANDBOX_CLOUD_CAPS",
    factory: "microsandboxCloud",
    pkg: "microsandbox",
  },
  superserve: {
    caps: "SUPERSERVE_CAPS",
    factory: "superserve",
    pkg: "@superserve/sdk",
  },
  tensorlake: {
    caps: "TENSORLAKE_CAPS",
    factory: "tensorlake",
    pkg: "tensorlake",
  },
  sprites: { caps: "SPRITES_CAPS", factory: "sprites", pkg: "@fly/sprites" },
  freestyle: { caps: "FREESTYLE_CAPS", factory: "freestyle", pkg: "freestyle" },
  maritime: { caps: "MARITIME_CAPS", factory: "maritime", pkg: "maritime-sdk" },
  boxd: { caps: "BOXD_CAPS", factory: "boxd", pkg: "@boxd-sh/sdk" },
  together: {
    caps: "TOGETHER_CAPS",
    factory: "together",
    pkg: "together-sandbox",
  },
  "upstash-box": {
    caps: "UPSTASH_BOX_CAPS",
    factory: "upstashBox",
    pkg: "@upstash/box",
  },
  styne: { caps: "STYNE_CAPS", factory: "styne", pkg: null },
  agent37: { caps: "AGENT37_CAPS", factory: "agent37", pkg: null },
};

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
      "Credentials are read from the environment (e.g. E2B_API_KEY, DAYTONA_API_KEY,",
      "MODAL_TOKEN_ID/MODAL_TOKEN_SECRET; see each provider's docs). caps and doctor",
      "run fully offline; docker and agentos need no credentials.",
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

// Bounds mirror the provider ranges previously enforced by optional npm peers.
const SDK_VERSIONS: Record<string, [minimum: string, before?: string]> = {
  "@aws-sdk/client-lambda-microvms": ["3.1100.0"],
  "@basetenlabs/sandbox": ["0.5.0", "0.6.0"],
  "@beamcloud/beam-js": ["1.1.0"],
  "@blaxel/core": ["0.3.0"],
  "@boatdev/sdk": ["1.14.1", "2.0.0"],
  "@boxd-sh/sdk": ["0.3.7", "0.4.0"],
  "@buddy-works/sandbox-sdk": ["0.3.0", "0.4.0"],
  "@cloudflare/sandbox": ["0.12.14", "0.13.0"],
  "@codesandbox/sdk": ["2.4.0", "3.0.0"],
  "@daytona/sdk": ["2.0.0"],
  "@e2b/code-interpreter": ["2.9.0"],
  "@fly/sprites": ["0.2.5"],
  "@insforge/instabox-sdk": ["0.11.0", "0.12.0"],
  "@luxorai/sandbox": ["1.7.0", "2.0.0"],
  "@northflank/js-client": ["0.13.0"],
  "@rivet-dev/agentos-core": ["0.4.9", "0.5.0"],
  "@runloop/api-client": ["1.24.0"],
  "@superserve/sdk": ["0.13.0"],
  "@upstash/box": ["0.8.0"],
  "@vercel/sandbox": ["4.0.0"],
  disk: ["1.15.1"],
  freestyle: ["0.2.20"],
  "maritime-sdk": ["0.13.0", "0.14.0"],
  microsandbox: ["0.8.3", "0.9.0"],
  modal: ["0.11.0"],
  morphcloud: ["0.0.20"],
  railway: ["3.4.0"],
  tensorlake: ["0.5.0"],
  "together-sandbox": ["4.0.0"],
};

function checkProviderSdk(pkg: string): boolean {
  const bounds = SDK_VERSIONS[pkg];
  if (!bounds) {
    throw new Error(`Missing SDK version bounds for ${pkg}`);
  }
  const [minimum, before] = bounds;
  const range = `>=${minimum}${before ? ` <${before}` : ""}`;
  const install = `npm install "${pkg}@${range}"`;
  let entry: string;
  try {
    entry = fileURLToPath(import.meta.resolve(pkg));
    if (!existsSync(entry)) {
      throw new Error("missing entry");
    }
  } catch {
    write(
      `  ✖ provider SDK '${pkg}' is missing or unresolvable — run: ${install}`
    );
    return false;
  }
  // Some SDKs hide package.json through exports or nest their entry in dist/.
  for (let dir = dirname(entry); dirname(dir) !== dir; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) {
      continue;
    }
    const { name, version } = JSON.parse(readFileSync(manifest, "utf-8"));
    if (name !== pkg) {
      continue;
    }
    if (typeof version !== "string") {
      break;
    }
    const stable =
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z.-]+)?$/.test(
        version
      );
    const release = version.split("+")[0] ?? "";
    const compare = (bound: string) =>
      release.localeCompare(bound, "en", { numeric: true });
    const supported =
      stable && compare(minimum) >= 0 && (!before || compare(before) < 0);
    write(
      `  ${supported ? "✔" : "✖"} provider SDK '${pkg}' ${version} (supported: ${range})${supported ? "" : ` — run: ${install}`}`
    );
    return supported;
  }
  write(
    `  ✖ cannot determine installed version of '${pkg}' (supported: ${range})`
  );
  return false;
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
      const sdkOk = checkProviderSdk(meta.pkg);
      ok &&= sdkOk;
    } else {
      write(`  ✔ ${id} needs no extra SDK (uses the platform REST API)`);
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

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return 0;
  }

  switch (cmd) {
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
