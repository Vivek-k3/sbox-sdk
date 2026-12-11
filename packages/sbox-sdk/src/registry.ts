/**
 * Provider registry shared by the `sbox` CLI and the factory contract tests:
 * id -> exported factory/caps names, plus the env vars each factory reads.
 */
import type { SandboxProvider } from "./internal/types.js";

export type ProviderFactory = (
  opts?: Record<string, unknown>
) => SandboxProvider;

export interface ProviderMeta {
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
export const ENV_OPTIONS: Record<string, Record<string, string>> = {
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

export function optionsFromEnv(id: string): Record<string, unknown> {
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
export const PROVIDERS: Record<string, ProviderMeta> = {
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
