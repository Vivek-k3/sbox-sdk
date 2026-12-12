/**
 * Single source of truth for each adapter's authentication / credential needs.
 *
 * Transcribed from each adapter's options interface in
 * `packages/sbox-sdk/src/<provider>/index.ts`. `required` means the credential
 * is needed to use the provider at all (even when the option itself is optional
 * because the underlying SDK can resolve it from the environment). The `env`
 * column is the conventional environment variable you'd source the value from;
 * unless noted, the sbox-sdk adapter takes it as a factory option (you read the
 * env yourself, e.g. `apiKey: process.env.E2B_API_KEY!`).
 */

export interface AuthVar {
  /** Factory option key (dotted for nested, e.g. `credentials.accessKeyId`). */
  option: string;
  /** Conventional environment variable, or null when it's not env-backed. */
  env: string | null;
  required: boolean;
  description: string;
}

export interface ProviderAuth {
  summary: string;
  vars: AuthVar[];
  notes?: string;
}

export const PROVIDER_AUTH: Record<string, ProviderAuth> = {
  agent37: {
    notes:
      "One `sk_live_` workspace key covers both planes: the adapter sends it as `Authorization: Bearer` to api.agent37.com and as `X-Agent37-Key` to exec and preview URLs on agent37.app. Creating an instance needs one day of its running rate in the workspace wallet.",
    summary: "An Agent37 workspace API key.",
    vars: [
      {
        description:
          "Workspace key, `sk_live_…` (Dashboard → Cloud API → API keys). Read from AGENT37_API_KEY when omitted.",
        env: "AGENT37_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description:
          'Instance type: "default", "vm" (own kernel, 2.5x compute) or "performance" (reserved cores, 4x).',
        env: "AGENT37_INSTANCE_TYPE",
        option: "instanceType",
        required: false,
      },
      {
        description:
          'Default region: "us" (default), "eu" or "ap-south" (the last two run vm and performance only).',
        env: "AGENT37_REGION",
        option: "region",
        required: false,
      },
    ],
  },
  agentos: {
    notes:
      "No account, key or Docker daemon: the adapter boots an agentOS VM inside your Node process. Install the optional peer dependency @rivet-dev/agentos-core; agentOS needs Node >= 22 on macOS or Linux (glibc), x64 or arm64.",
    summary: "No credentials: runs in-process.",
    vars: [],
  },
  archil: {
    notes:
      "The disk SDK resolves ARCHIL_API_KEY and ARCHIL_REGION when factory options are omitted. Node >=22.19 is required.",
    summary: "An Archil API key and optional region.",
    vars: [
      {
        description: "Full Archil API key, including its key- prefix.",
        env: "ARCHIL_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Default region, for example aws-us-east-1.",
        env: "ARCHIL_REGION",
        option: "region",
        required: false,
      },
      {
        description:
          "Control-plane override. Pass this option explicitly or use the sbox CLI environment mapping.",
        env: "ARCHIL_BASE_URL",
        option: "baseUrl",
        required: false,
      },
    ],
  },
  "aws-lambda": {
    notes:
      "Credentials and region resolve through the standard AWS SDK chain (environment variables, shared config, or an instance/task role) when the `credentials` / `region` options are omitted.",
    summary: "Standard AWS credentials + a MicroVM image ARN.",
    vars: [
      {
        description:
          "ARN of the MicroVM image (or pass `template` per `create()`).",
        env: null,
        option: "imageIdentifier",
        required: true,
      },
      {
        description: "AWS region the MicroVMs run in.",
        env: "AWS_REGION",
        option: "region",
        required: true,
      },
      {
        description: "AWS access key id.",
        env: "AWS_ACCESS_KEY_ID",
        option: "credentials.accessKeyId",
        required: true,
      },
      {
        description: "AWS secret access key.",
        env: "AWS_SECRET_ACCESS_KEY",
        option: "credentials.secretAccessKey",
        required: true,
      },
      {
        description: "Session token for temporary credentials.",
        env: "AWS_SESSION_TOKEN",
        option: "credentials.sessionToken",
        required: false,
      },
    ],
  },
  baseten: {
    notes:
      "Node 22+. Install the pinned experimental @basetenlabs/sandbox@0.5.0 SDK. An injected fetch bypasses the optional undici loader.",
    summary: "Baseten API key; multi-team accounts also need a team ID.",
    vars: [
      {
        description: "Baseten API key.",
        env: "BASETEN_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Required when your account belongs to several teams.",
        env: "BASETEN_TEAM_ID",
        option: "teamId",
        required: false,
      },
      {
        description: "Default sandbox and volume region.",
        env: "BASETEN_REGION",
        option: "region",
        required: false,
      },
    ],
  },
  beam: {
    notes:
      "Token and workspace fall back to the standard Beam environment when the options are omitted.",
    summary: "An API token + workspace id.",
    vars: [
      {
        description: "Beam API token.",
        env: "BEAM_TOKEN",
        option: "token",
        required: true,
      },
      {
        description: "Beam workspace id.",
        env: "BEAM_WORKSPACE_ID",
        option: "workspaceId",
        required: true,
      },
      {
        description: "Default base image when a spec omits `template`.",
        env: null,
        option: "image",
        required: false,
      },
    ],
  },
  blaxel: {
    notes:
      "Falls back to Blaxel's standard environment (BL_API_KEY / BL_WORKSPACE) when the options are omitted.",
    summary: "An API key + workspace.",
    vars: [
      {
        description: "Blaxel API key.",
        env: "BL_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Blaxel workspace.",
        env: "BL_WORKSPACE",
        option: "workspace",
        required: true,
      },
      {
        description: "Default sandbox image when a spec omits `template`.",
        env: null,
        option: "image",
        required: false,
      },
    ],
  },
  boat: {
    summary: "A Boat API key.",
    vars: [
      {
        description: "Boat API key (boat_...).",
        env: "BOAT_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "API base URL. Defaults to https://boat.dev/api/v1.",
        env: "BOAT_API_BASE",
        option: "baseUrl",
        required: false,
      },
    ],
  },
  boxd: {
    notes:
      "Node gRPC transport. baseUrl selects a hosted or self-hosted cluster; region selects its region.",
    summary: "An API key or session token.",
    vars: [
      {
        description: "boxd API key.",
        env: "BOXD_API_KEY",
        option: "apiKey",
        required: false,
      },
      {
        description: "Session token, takes precedence over the API key.",
        env: "BOXD_TOKEN",
        option: "token",
        required: false,
      },
      {
        description: "Cluster endpoint, defaults to https://boxd.sh:9443.",
        env: "BOXD_BASE_URL",
        option: "baseUrl",
        required: false,
      },
      {
        description: "Default region, such as fra or nyc.",
        env: "BOXD_REGION",
        option: "region",
        required: false,
      },
      {
        description: "Organization to create and list machines in.",
        env: "BOXD_ORG",
        option: "org",
        required: false,
      },
    ],
  },
  buddy: {
    notes:
      "Enable the API in Buddy workspace settings. Grant SANDBOX_READ, SANDBOX_WRITE and SANDBOX_MANAGE for deletion. Buddy's SDK requires Node ^20.19.0 or >=22.12.0.",
    summary: "A personal access token, workspace and project.",
    vars: [
      {
        description: "Buddy personal access token.",
        env: "BUDDY_TOKEN",
        option: "token",
        required: true,
      },
      {
        description: "Workspace slug.",
        env: "BUDDY_WORKSPACE",
        option: "workspace",
        required: true,
      },
      {
        description: "Project slug.",
        env: "BUDDY_PROJECT",
        option: "project",
        required: true,
      },
      {
        description: "API region: US (default), EU or AS.",
        env: "BUDDY_REGION",
        option: "region",
        required: false,
      },
      {
        description: "Self-hosted API URL, including /api where required.",
        env: "BUDDY_API_URL",
        option: "apiUrl",
        required: false,
      },
    ],
  },
  cloudflare: {
    notes:
      "Cloudflare runs inside a Worker; authorization is the binding configured in wrangler.toml, not an environment variable.",
    summary: "No API key — a Worker Durable Object binding.",
    vars: [
      {
        description:
          "The Durable Object namespace binding for your exported Sandbox class, read from the Worker `env`.",
        env: null,
        option: "binding",
        required: true,
      },
      {
        description:
          "Deprecated and ignored: previews now use `sandbox.tunnels` (set `namedTunnels: true` for tunnels on your own zone).",
        env: null,
        option: "hostname",
        required: false,
      },
    ],
  },
  codesandbox: {
    summary: "A single API key.",
    vars: [
      {
        description: "CodeSandbox API key.",
        env: "CSB_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description:
          "Default template/sandbox id to fork from when `template` is omitted.",
        env: null,
        option: "templateId",
        required: false,
      },
    ],
  },
  daytona: {
    summary: "A single API key (plus an optional region).",
    vars: [
      {
        description: "Your Daytona API key.",
        env: "DAYTONA_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Override the Daytona API URL (self-hosted).",
        env: "DAYTONA_API_URL",
        option: "apiUrl",
        required: false,
      },
      {
        description: 'Target region, e.g. "us" or "eu".',
        env: "DAYTONA_TARGET",
        option: "target",
        required: false,
      },
    ],
  },
  docker: {
    notes:
      "No account or key: the adapter talks to the local Docker Engine socket. Discovery order: DOCKER_HOST, OrbStack, /var/run/docker.sock, Docker Desktop, Colima, Rancher Desktop, Podman.",
    summary: "No credentials: a local Docker-compatible daemon.",
    vars: [
      {
        description: "Daemon socket (unix:// or tcp://). Overrides discovery.",
        env: "DOCKER_HOST",
        option: "socketPath",
        required: false,
      },
    ],
  },
  e2b: {
    summary: "A single API key.",
    vars: [
      {
        description: "Your E2B API key.",
        env: "E2B_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Self-hosted E2B domain, if not the default cloud.",
        env: null,
        option: "domain",
        required: false,
      },
    ],
  },
  fly: {
    summary: "An API token + the target app name.",
    vars: [
      {
        description: "Fly API token (`fly auth token`).",
        env: "FLY_API_TOKEN",
        option: "apiToken",
        required: true,
      },
      {
        description: "The Fly app the machines run in (must already exist).",
        env: "FLY_APP_NAME",
        option: "appName",
        required: true,
      },
      {
        description: 'Default region, e.g. "iad".',
        env: "FLY_REGION",
        option: "region",
        required: false,
      },
      {
        description: "Default machine image.",
        env: null,
        option: "image",
        required: false,
      },
      {
        description:
          "Public app domain for preview URLs; defaults to <appName>.fly.dev.",
        env: null,
        option: "appDomain",
        required: false,
      },
      {
        description: "Override the Machines API base URL.",
        env: null,
        option: "apiBaseUrl",
        required: false,
      },
    ],
  },
  freestyle: {
    summary: "A Freestyle API key.",
    vars: [
      {
        description: "Freestyle API key.",
        env: "FREESTYLE_API_KEY",
        option: "apiKey",
        required: true,
      },
    ],
  },
  instabox: {
    notes:
      "Uses X-API-Key. SDK falls back to INSTABOX_API_KEY and INSTABOX_API_URL. verify lists machines and requires machines:read. Vault delivery is enabled by the SDK unless vault:false is passed.",
    summary: "An Instabox API key, scoped to the operations you use.",
    vars: [
      {
        description: "Instabox scoped API key.",
        env: "INSTABOX_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Defaults to https://api.instabox.sh.",
        env: "INSTABOX_API_URL",
        option: "apiUrl",
        required: false,
      },
    ],
  },
  isorun: {
    notes:
      "The adapter sends the key as `Authorization: Bearer` to the runner of the key's region (`isorun_live_us_...` -> run-us.isorun.ai). Port URLs need the same header, so `Preview.auth` carries your API key.",
    summary: "An Isorun API key.",
    vars: [
      {
        description:
          "API key, `isorun_live_<region>_...` (app.isorun.ai). Read from ISORUN_API_KEY when omitted.",
        env: "ISORUN_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Runner URL. Derived from the key's region when omitted.",
        env: "ISORUN_API_URL",
        option: "apiUrl",
        required: false,
      },
    ],
  },
  luxor: {
    notes:
      "Requires Node 22+. The SDK reads LUXOR_API_KEY or LUXOR_AUTH_TOKEN and legacy TENKI equivalents when options are omitted. verify() calls identity without creating a session.",
    summary: "A Luxor sandbox API key or auth token.",
    vars: [
      {
        description: "Luxor sandbox API key, prefix lx_.",
        env: "LUXOR_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Alternative auth token. Pass apiKey or authToken.",
        env: "LUXOR_AUTH_TOKEN",
        option: "authToken",
        required: false,
      },
      {
        description: "API endpoint, defaults to https://api.luxor.ai.",
        env: "LUXOR_API_ENDPOINT",
        option: "baseUrl",
        required: false,
      },
    ],
  },
  maritime: {
    notes:
      "The SDK reads MARITIME_API_KEY and MARITIME_API_URL when options are omitted. A trial or paid plan is needed to create VMs; verify only lists existing VMs.",
    summary: "Maritime API key with sandboxes or manage scope.",
    vars: [
      {
        description: "Account API key, normally prefixed mk_.",
        env: "MARITIME_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Defaults to https://api.maritime.sh.",
        env: "MARITIME_API_URL",
        option: "baseUrl",
        required: false,
      },
    ],
  },
  memory: {
    summary: "No credentials — runs in-process.",
    vars: [],
  },
  microsandbox: {
    notes:
      "Node 22+. The local factory uses a retained LocalContext and ignores MSB_BACKEND. Linux needs KVM, macOS needs Apple Silicon, Windows needs WHP.",
    summary:
      "No account or API key. Requires the local native runtime and hardware virtualization.",
    vars: [
      {
        description: "Default OCI image. alpine:3.22 when omitted.",
        env: "MSB_IMAGE",
        option: "image",
        required: false,
      },
    ],
  },
  "microsandbox-cloud": {
    notes:
      "The SDK reads MSB_API_KEY/MSB_API_URL when options are omitted. profile is explicit in TypeScript and mapped from MSB_PROFILE by the CLI. Cloud has a smaller capability map.",
    summary: "An organization API key or stored Microsandbox remote profile.",
    vars: [
      {
        description: "Cloud key, required unless a stored profile supplies it.",
        env: "MSB_API_KEY",
        option: "apiKey",
        required: false,
      },
      {
        description: "API endpoint. Defaults to https://api.microsandbox.dev.",
        env: "MSB_API_URL",
        option: "apiUrl",
        required: false,
      },
      {
        description:
          "Stored remote profile. Pass profile explicitly; cannot combine with explicit key/URL/timeout.",
        env: "MSB_PROFILE",
        option: "profile",
        required: false,
      },
      {
        description: "Default OCI image.",
        env: "MSB_IMAGE",
        option: "image",
        required: false,
      },
    ],
  },
  modal: {
    notes:
      "Credentials fall back to the standard Modal environment (MODAL_TOKEN_ID / MODAL_TOKEN_SECRET) when the options are omitted.",
    summary: "A token id + secret (or Modal's standard environment).",
    vars: [
      {
        description: "Modal token id.",
        env: "MODAL_TOKEN_ID",
        option: "tokenId",
        required: true,
      },
      {
        description: "Modal token secret.",
        env: "MODAL_TOKEN_SECRET",
        option: "tokenSecret",
        required: true,
      },
      {
        description: "Modal environment name.",
        env: "MODAL_ENVIRONMENT",
        option: "environment",
        required: false,
      },
      {
        description:
          'App to attach sandboxes to (created if missing). Defaults to "sbox-sdk".',
        env: null,
        option: "appName",
        required: false,
      },
      {
        description: "Default container image when a spec omits `template`.",
        env: null,
        option: "image",
        required: false,
      },
    ],
  },
  morph: {
    notes:
      "Morph is snapshot-first: pass a snapshot id as `template` to boot it directly, or any other value as an image to snapshot first.",
    summary: "A single API key.",
    vars: [
      {
        description: "MorphCloud API key.",
        env: "MORPH_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Override the MorphCloud API base URL.",
        env: null,
        option: "baseUrl",
        required: false,
      },
      {
        description:
          'Default image to snapshot from when `template` is not a snapshot id (default "morphvm-minimal").',
        env: null,
        option: "imageId",
        required: false,
      },
      {
        description: "Default vCPUs for a lazily-created snapshot.",
        env: null,
        option: "vcpus",
        required: false,
      },
      {
        description: "Default memory (MB) for a lazily-created snapshot.",
        env: null,
        option: "memory",
        required: false,
      },
      {
        description: "Default disk size for a lazily-created snapshot.",
        env: null,
        option: "diskSize",
        required: false,
      },
    ],
  },
  northflank: {
    summary: "An API token + the project the sandbox services live in.",
    vars: [
      {
        description: "Northflank API token.",
        env: "NORTHFLANK_TOKEN",
        option: "token",
        required: true,
      },
      {
        description: "Project the sandbox services are created in.",
        env: null,
        option: "projectId",
        required: true,
      },
      {
        description:
          'Compute plan for new sandboxes (default "nf-compute-200").',
        env: null,
        option: "deploymentPlan",
        required: false,
      },
      {
        description: 'Default base image (default "ubuntu:22.04").',
        env: null,
        option: "image",
        required: false,
      },
      {
        description:
          "Ephemeral storage in MB for new sandboxes (default 2048).",
        env: null,
        option: "ephemeralStorageMB",
        required: false,
      },
    ],
  },
  railway: {
    notes:
      "Token and environment id fall back to RAILWAY_API_TOKEN / RAILWAY_ENVIRONMENT_ID when the options are omitted.",
    summary: "An API token + environment id.",
    vars: [
      {
        description: "Railway API token.",
        env: "RAILWAY_API_TOKEN",
        option: "token",
        required: true,
      },
      {
        description: "Target environment id the sandboxes run in.",
        env: "RAILWAY_ENVIRONMENT_ID",
        option: "environmentId",
        required: true,
      },
      {
        description:
          'Network isolation for new sandboxes ("ISOLATED" or "PRIVATE").',
        env: null,
        option: "networkIsolation",
        required: false,
      },
    ],
  },
  runloop: {
    summary: "A single API key.",
    vars: [
      {
        description: "Runloop API key (sent as the SDK bearer token).",
        env: "RUNLOOP_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Override the Runloop API base URL.",
        env: null,
        option: "baseURL",
        required: false,
      },
      {
        description: "Default blueprint id when a spec omits `template`.",
        env: null,
        option: "blueprintId",
        required: false,
      },
    ],
  },
  sprites: {
    summary: "A Fly Sprites token.",
    vars: [
      {
        description: "Sprites API token.",
        env: "SPRITES_TOKEN",
        option: "token",
        required: true,
      },
    ],
  },
  styne: {
    notes:
      "The adapter sends the key as `Authorization: Bearer` to api.styne.ai. Token-gated ports take the per-sandbox traffic token in an `e2b-traffic-access-token` header, which the adapter returns in `Preview.auth`.",
    summary: "A Styne API key.",
    vars: [
      {
        description:
          "API key (styne.ai dashboard → API keys). Read from STYNE_API_KEY when omitted.",
        env: "STYNE_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description:
          'Default region: "ash" (US East). "ams" is accepted and served in Ashburn for now.',
        env: "STYNE_REGION",
        option: "region",
        required: false,
      },
    ],
  },
  superserve: {
    notes: "The region is derived from the key prefix unless `baseUrl` is set.",
    summary: "A Superserve API key.",
    vars: [
      {
        description: "Superserve API key.",
        env: "SUPERSERVE_API_KEY",
        option: "apiKey",
        required: true,
      },
    ],
  },
  tensorlake: {
    summary: "A project-scoped Tensorlake API key.",
    vars: [
      {
        description: "Tensorlake API key.",
        env: "TENSORLAKE_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description: "Project id, only needed for client.volumes.",
        env: "TENSORLAKE_PROJECT_ID",
        option: "projectId",
        required: false,
      },
    ],
  },
  together: {
    notes:
      "Together Sandbox is allowlist-only; request access from Together AI.",
    summary: "A Together AI API key.",
    vars: [
      {
        description: "Together AI API key.",
        env: "TOGETHER_API_KEY",
        option: "apiKey",
        required: true,
      },
    ],
  },
  "upstash-box": {
    notes:
      "SSH is opt-in (`experimentalSsh: true`) because Box SSH uses this API key as the password.",
    summary: "An Upstash Box API key.",
    vars: [
      {
        description: "Upstash Box API key (Upstash Console → Box).",
        env: "UPSTASH_BOX_API_KEY",
        option: "apiKey",
        required: true,
      },
      {
        description:
          "API base URL. Defaults to https://us-east-1.box.upstash.com.",
        env: "UPSTASH_BOX_BASE_URL",
        option: "baseUrl",
        required: false,
      },
    ],
  },
  vercel: {
    notes:
      "When running on Vercel, the @vercel/sandbox SDK can resolve these from the standard environment (e.g. VERCEL_OIDC_TOKEN) automatically — pass them explicitly anywhere else.",
    summary:
      "An access token plus team and project ids, or a VERCEL_OIDC_TOKEN (all three options are then optional).",
    vars: [
      {
        description: "Vercel access token.",
        env: "VERCEL_TOKEN",
        option: "token",
        required: false,
      },
      {
        description: "The team that owns the project.",
        env: "VERCEL_TEAM_ID",
        option: "teamId",
        required: false,
      },
      {
        description: "The project to associate sandboxes with.",
        env: "VERCEL_PROJECT_ID",
        option: "projectId",
        required: false,
      },
    ],
  },
};
