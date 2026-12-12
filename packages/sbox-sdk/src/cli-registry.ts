/**
 * Provider registry shared by the `sbox` CLI and `sbox init`. Kept apart from
 * `cli.ts` because that module runs `main()` on import, which tests cannot do.
 */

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

/**
 * What a provider needs in the environment, for `sbox init` and `sbox doctor`.
 * Every name here must appear in that adapter's own source; `cli-registry.test.ts`
 * enforces it, so nothing is guessed.
 */
export interface ProviderEnv {
  /**
   * Alternative credential sets. The provider is configured when every name in
   * at least one set is present. The first set is the primary one: it is what
   * `.env.example` lists and what `sandbox.ts` reads. An empty list means no
   * credentials (local or in-memory providers).
   */
  credentials: string[][];
  /** Extra names `sandbox.ts` passes to the factory. None is needed to start. */
  optional?: string[];
  /**
   * Optional names the adapter reads from the environment itself when its
   * option is omitted, so `sandbox.ts` does not pass them (for example when the
   * option type is a union of literals). Listed in `.env.example` only.
   */
  selfRead?: string[];
  /** One line shown next to the credentials in `.env.example`. */
  note?: string;
}

export const PROVIDER_ENV: Record<string, ProviderEnv> = {
  agent37: { credentials: [["AGENT37_API_KEY"]] },
  agentos: { credentials: [] },
  archil: { credentials: [["ARCHIL_API_KEY"]] },
  "aws-lambda": {
    credentials: [["AWS_REGION", "AWS_LAMBDA_MICROVM_IMAGE_ARN"]],
    note: "AWS credentials come from the default AWS credential chain (env vars, AWS_PROFILE, SSO).",
  },
  baseten: {
    credentials: [["BASETEN_API_KEY"]],
    optional: [
      "BASETEN_TEAM_ID",
      "BASETEN_REGION",
      "BASETEN_IMAGE",
      "BASETEN_BASE_URL",
    ],
  },
  beam: { credentials: [["BEAM_TOKEN", "BEAM_WORKSPACE_ID"]] },
  blaxel: {
    credentials: [["BL_API_KEY", "BL_WORKSPACE"]],
  },
  boat: { credentials: [["BOAT_API_KEY"]], optional: ["BOAT_API_BASE"] },
  boxd: {
    credentials: [["BOXD_API_KEY"], ["BOXD_TOKEN"]],
    optional: ["BOXD_BASE_URL", "BOXD_REGION", "BOXD_ORG"],
  },
  buddy: {
    credentials: [["BUDDY_TOKEN", "BUDDY_WORKSPACE", "BUDDY_PROJECT"]],
    optional: ["BUDDY_API_URL"],
    selfRead: ["BUDDY_REGION"],
  },
  codesandbox: { credentials: [["CSB_API_KEY"]] },
  daytona: { credentials: [["DAYTONA_API_KEY"]], optional: ["DAYTONA_TARGET"] },
  docker: { credentials: [], optional: ["DOCKER_HOST"] },
  e2b: { credentials: [["E2B_API_KEY"]], optional: ["E2B_DOMAIN"] },
  fly: {
    credentials: [["FLY_API_TOKEN", "FLY_APP_NAME"]],
    optional: ["FLY_REGION"],
  },
  freestyle: {
    credentials: [["FREESTYLE_API_KEY"]],
    optional: ["FREESTYLE_BASE_URL"],
  },
  instabox: {
    credentials: [["INSTABOX_API_KEY"]],
    optional: ["INSTABOX_API_URL"],
  },
  luxor: {
    credentials: [
      ["LUXOR_API_KEY"],
      ["LUXOR_AUTH_TOKEN"],
      ["TENKI_API_KEY"],
      ["TENKI_AUTH_TOKEN"],
    ],
  },
  maritime: {
    credentials: [["MARITIME_API_KEY"]],
    optional: ["MARITIME_API_URL"],
  },
  memory: { credentials: [] },
  microsandbox: { credentials: [], optional: ["MSB_IMAGE"] },
  "microsandbox-cloud": {
    credentials: [["MSB_API_KEY"]],
    optional: ["MSB_IMAGE"],
  },
  modal: {
    credentials: [["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"]],
    optional: ["MODAL_ENVIRONMENT"],
  },
  morph: { credentials: [["MORPH_API_KEY"]] },
  northflank: {
    credentials: [["NORTHFLANK_API_TOKEN", "NORTHFLANK_PROJECT_ID"]],
    optional: ["NORTHFLANK_TEAM_ID"],
  },
  railway: {
    credentials: [
      ["RAILWAY_TOKEN"],
      ["RAILWAY_API_TOKEN", "RAILWAY_ENVIRONMENT_ID"],
    ],
    optional: ["RAILWAY_ENVIRONMENT_ID"],
  },
  runloop: { credentials: [["RUNLOOP_API_KEY"]] },
  sprites: { credentials: [["SPRITES_TOKEN"]], optional: ["SPRITES_BASE_URL"] },
  styne: {
    credentials: [["STYNE_API_KEY"]],
    optional: ["STYNE_REGION"],
  },
  superserve: {
    credentials: [["SUPERSERVE_API_KEY"]],
    optional: ["SUPERSERVE_BASE_URL"],
  },
  tensorlake: {
    credentials: [["TENSORLAKE_API_KEY"]],
    optional: ["TENSORLAKE_PROJECT_ID"],
  },
  together: {
    credentials: [["TOGETHER_API_KEY"]],
    optional: ["TOGETHER_BASE_URL"],
  },
  "upstash-box": {
    credentials: [["UPSTASH_BOX_API_KEY"]],
    optional: ["UPSTASH_BOX_BASE_URL"],
  },
  vercel: {
    credentials: [
      ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],
      ["VERCEL_OIDC_TOKEN"],
    ],
    note: "Or run `vercel env pull` to get VERCEL_OIDC_TOKEN instead.",
  },
};
