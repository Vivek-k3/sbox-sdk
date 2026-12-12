/**
 * Single source of truth for the homepage's provider/capability data.
 *
 * The levels here are transcribed verbatim from each adapter's `CapabilityMap`
 * in `packages/sbox-sdk/src/<provider>/index.ts`, so the matrix, the provider
 * rail, and the routing field can never drift from the real SDK.
 */

import generated from "./capabilities.generated.json";

export type Level = "native" | "emulated" | "unsupported";

export type CapabilityKey =
  | "list"
  | "stop"
  | "pause"
  | "setTimeout"
  | "background"
  | "streaming"
  | "killProcess"
  | "pty"
  | "stdin"
  | "filesWatch"
  | "filesUpload"
  | "codeInterpreter"
  | "statefulKernel"
  | "exposePort"
  | "privatePreview"
  | "egressControl"
  | "ssh"
  | "proxiedFetch"
  | "snapshot"
  | "fork"
  | "volumes"
  | "templateBuild"
  | "gpu"
  | "region"
  | "secretsVault"
  | "metrics";

export interface CapabilityGroup {
  /** Group label as it appears in the docs capability table. */
  group: string;
  caps: { key: CapabilityKey; label: string }[];
}

export const CAPABILITY_GROUPS: CapabilityGroup[] = [
  {
    caps: [
      { key: "list", label: "list" },
      { key: "stop", label: "stop" },
      { key: "pause", label: "pause" },
      { key: "setTimeout", label: "setTimeout" },
    ],
    group: "lifecycle",
  },
  {
    caps: [
      { key: "background", label: "background" },
      { key: "streaming", label: "streaming" },
      { key: "killProcess", label: "killProcess" },
      { key: "pty", label: "pty" },
      { key: "stdin", label: "stdin" },
    ],
    group: "exec",
  },
  {
    caps: [
      { key: "filesWatch", label: "filesWatch" },
      { key: "filesUpload", label: "filesUpload" },
    ],
    group: "filesystem",
  },
  {
    caps: [
      { key: "codeInterpreter", label: "codeInterpreter" },
      { key: "statefulKernel", label: "statefulKernel" },
    ],
    group: "code",
  },
  {
    caps: [
      { key: "exposePort", label: "exposePort" },
      { key: "privatePreview", label: "privatePreview" },
      { key: "egressControl", label: "egressControl" },
      { key: "ssh", label: "ssh" },
      { key: "proxiedFetch", label: "proxiedFetch" },
    ],
    group: "network",
  },
  {
    caps: [
      { key: "snapshot", label: "snapshot" },
      { key: "fork", label: "fork" },
      { key: "volumes", label: "volumes" },
      { key: "templateBuild", label: "templateBuild" },
    ],
    group: "snapshot",
  },
  {
    caps: [
      { key: "gpu", label: "gpu" },
      { key: "region", label: "region" },
      { key: "secretsVault", label: "secretsVault" },
      { key: "metrics", label: "metrics" },
    ],
    group: "meta",
  },
];

export const CAPABILITY_KEYS: CapabilityKey[] = CAPABILITY_GROUPS.flatMap((g) =>
  g.caps.map((c) => c.key)
);

export type PreviewModel =
  | "ip"
  | "subdomain"
  | "declaredPorts"
  | "wildcardDNS"
  | "tunnel"
  | "none";

export interface Provider {
  id: string;
  /** Display name. */
  name: string;
  /** Adapter import subpath, e.g. `sbox-sdk/e2b`. */
  subpath: string;
  /** Docs link. */
  href: string;
  /** One-line character note. */
  note: string;
  previewModel: PreviewModel;
  caps: Record<CapabilityKey, Level>;
  /** Private previews usable from a browser WebSocket. */
  previewBrowserAuth: boolean;
  templateSources: string[];
  deprecated: boolean;
  /** Create contract: retry safety, spec fidelity, size presets and limits. */
  contract: Contract;
  /** Last live conformance record, or null when the adapter has none. */
  verified: LiveVerification | null;
}

/**
 * One record from `packages/sbox-sdk/src/live/verified.json`. A record with a
 * null `date` means the adapter passed live in an earlier run that has no
 * dated record or check count.
 */
export interface LiveVerification {
  date: string | null;
  failed: number | null;
  failingSince?: string | null;
  failures?: string[];
  lastVerified?: string | null;
  notes: string;
  passed: number | null;
  runUrl?: string;
  sdkVersion: string | null;
  skipped: number | null;
}

export type Idempotency = "exact" | "best-effort" | "none";
export type SpecFidelity = "exact" | "approximate" | "ignored" | "rejected";
export type SpecField =
  | "vcpus"
  | "memoryMB"
  | "diskMB"
  | "shmMB"
  | "gpu"
  | "idleTimeoutMs"
  | "maxAgeMs";
export type SizePreset = "small" | "medium" | "large" | "xlarge";

export interface Resources {
  diskMB?: number;
  memoryMB?: number;
  vcpus?: number;
}

export interface Limits {
  idleTimeoutStepMs?: number;
  maxAgeStepMs?: number;
  maxLabelKeyLength?: number;
  maxLabelValueLength?: number;
  maxLabels?: number;
  maxPorts?: number;
  minIdleTimeoutMs?: number;
  minMaxAgeMs?: number;
}

export interface Contract {
  idempotency: Idempotency;
  limits: Limits;
  /** Each preset's resources, or undefined when the provider lacks that tier. */
  sizes: Partial<Record<SizePreset, Resources>>;
  /** True when the provider declares its own tiers, false for the default ladder. */
  nativeSizes: boolean;
  specSupport: Record<SpecField, SpecFidelity>;
}

export const SPEC_FIELDS: SpecField[] = [
  "vcpus",
  "memoryMB",
  "diskMB",
  "shmMB",
  "gpu",
  "idleTimeoutMs",
  "maxAgeMs",
];

export const SIZE_PRESETS: SizePreset[] = [
  "small",
  "medium",
  "large",
  "xlarge",
];

/** Mirrors `DEFAULT_SIZES` in packages/sbox-sdk/src/internal/capabilities.ts. */
export const DEFAULT_SIZES: Record<SizePreset, Resources> = {
  large: { diskMB: 40_960, memoryMB: 8192, vcpus: 4 },
  medium: { diskMB: 20_480, memoryMB: 4096, vcpus: 2 },
  small: { diskMB: 10_240, memoryMB: 2048, vcpus: 1 },
  xlarge: { diskMB: 81_920, memoryMB: 16_384, vcpus: 8 },
};

/**
 * Capability levels + flags are GENERATED from the built SDK by
 * `pnpm --filter sbox-sdk gen:capabilities` (see packages/sbox-sdk/scripts).
 * Only display metadata lives here.
 */

interface GeneratedEntry {
  caps: Record<CapabilityKey, Level>;
  deprecated: boolean;
  flags: {
    idempotency: Idempotency;
    limits: Limits;
    previewBrowserAuth: boolean;
    previewModel: PreviewModel;
    sizes: Partial<Record<SizePreset, Resources>> | null;
    specSupport: Partial<Record<SpecField, SpecFidelity>>;
    templateSources: string[];
  };
  name: string;
  verified: LiveVerification | null;
}

const GEN = generated as unknown as Record<string, GeneratedEntry>;

const META: [id: string, name: string, note: string][] = [
  [
    "memory",
    "In-Memory",
    "Zero-config, in-process: the reference adapter, for tests.",
  ],
  [
    "docker",
    "Docker",
    "Local containers via the Engine API: OrbStack, Docker Desktop, Colima, Podman.",
  ],
  [
    "agentos",
    "Rivet agentOS",
    "In-process WebAssembly + V8 VM: no credentials, no Docker, boots in ~1s.",
  ],
  [
    "archil",
    "Archil",
    "Persistent Firecracker VMs with Archil disks, PTY and header-auth previews.",
  ],
  [
    "microsandbox",
    "Microsandbox",
    "Local libkrun microVMs with retained jobs, snapshots and forks. Beta; Node 22+.",
  ],
  [
    "microsandbox-cloud",
    "Microsandbox Cloud",
    "Managed microVMs with streamed exec, PTY, files and stopped disk snapshots. Beta.",
  ],
  ["e2b", "E2B", "Firecracker microVMs, code interpreter, Template builds."],
  [
    "daytona",
    "Daytona",
    "Fast sandboxes with signed browser-safe previews and image builds.",
  ],
  [
    "vercel",
    "Vercel",
    "Named Firecracker sandboxes with snapshots, fork and Drives.",
  ],
  ["modal", "Modal", "Serverless containers, GPUs, connect-token previews."],
  [
    "tensorlake",
    "Tensorlake",
    "MicroVMs with memory snapshots, fork, PTY and GPUs.",
  ],
  [
    "superserve",
    "Superserve",
    "Firecracker microVMs, per-port previews, BuildSpec templates.",
  ],
  [
    "sprites",
    "Fly Sprites",
    "Named persistent VMs that pause when idle; checkpoints.",
  ],
  [
    "freestyle",
    "Freestyle",
    "KVM VMs with snapshots, fork and TLS credential injection.",
  ],
  [
    "together",
    "Together",
    "CodeSandbox successor: Dockerfile snapshots, hibernate/resume.",
  ],
  [
    "maritime",
    "Maritime",
    "Short-lived Firecracker VMs with file watches, memory snapshots and templates.",
  ],
  [
    "boxd",
    "boxd",
    "Persistent Linux microVMs with memory snapshots, fork and public HTTPS previews.",
  ],
  [
    "luxor",
    "Luxor Agent Cloud",
    "Linux microVMs with memory snapshots, fork, volumes and public previews.",
  ],
  [
    "buddy",
    "Buddy Sandboxes",
    "Persistent Ubuntu VMs with idle stop, HTTP tunnels and disk snapshots.",
  ],
  [
    "instabox",
    "Instabox",
    "Persistent Firecracker machines with memory-preserving pause, disk snapshots and browser-authenticated previews.",
  ],
  [
    "upstash-box",
    "Upstash Box",
    "Persistent containers that pause when idle; previews and snapshots.",
  ],
  [
    "styne",
    "Styne",
    "MicroVMs from warm pools: pause with memory, fork, snapshots, volumes, live egress rules.",
  ],
  [
    "agent37",
    "Agent37",
    "Always-on sandboxes that sleep when idle; signed previews, fork, Dockerfile builds.",
  ],
  [
    "baseten",
    "Baseten",
    "Hosted microVMs with streamed commands, private previews, images and volumes.",
  ],
  [
    "blaxel",
    "Blaxel",
    "Standby sandboxes with snapshots, fork and preview tokens.",
  ],
  [
    "boat",
    "Boat",
    "Persistent Ubuntu VMs, disk snapshots, SSH and protected previews.",
  ],
  ["beam", "Beam", "Serverless sandboxes with GPUs, images and snapshots."],
  [
    "railway",
    "Railway",
    "Isolated Debian VMs with checkpoints, fork and domains.",
  ],
  [
    "northflank",
    "Northflank",
    "Container services with snapshots, GPUs and PTY.",
  ],
  ["fly", "Fly Machines", "Raw Fly Machines over REST, volumes and secrets."],
  [
    "aws-lambda",
    "AWS Lambda MicroVMs",
    "Snapshotted microVMs built from a Dockerfile.",
  ],
  [
    "morph",
    "Morph",
    "Snapshot-chain VMs with branching (maintenance-only TS SDK).",
  ],
  [
    "cloudflare",
    "Cloudflare",
    "Container sandboxes on Workers (0.x, deprecated).",
  ],
  ["codesandbox", "CodeSandbox", "Deprecated: moved to Together Sandbox."],
  ["runloop", "Runloop", "Deprecated: the service is winding down."],
];

export const PROVIDERS: Provider[] = META.map(([id, name, note]) => {
  const g = GEN[id];
  if (!g) {
    throw new Error(`capabilities.generated.json has no entry for ${id}`);
  }
  const { flags } = g;
  return {
    caps: g.caps,
    contract: {
      idempotency: flags.idempotency,
      limits: flags.limits,
      nativeSizes: flags.sizes !== null,
      sizes: flags.sizes ?? DEFAULT_SIZES,
      specSupport: Object.fromEntries(
        SPEC_FIELDS.map((f) => [f, flags.specSupport[f] ?? "exact"])
      ) as Record<SpecField, SpecFidelity>,
    },
    deprecated: g.deprecated,
    href: `/adapters/${id}`,
    id,
    name,
    note,
    previewBrowserAuth: flags.previewBrowserAuth,
    previewModel: flags.previewModel,
    subpath: `sbox-sdk/${id}`,
    templateSources: flags.templateSources,
    verified: g.verified,
  };
});

/** How many capabilities a provider supports natively — used to size rail dots. */
export const nativeCount = (p: Provider): number =>
  CAPABILITY_KEYS.filter((k) => p.caps[k] === "native").length;

export const supportedCount = (p: Provider): number =>
  CAPABILITY_KEYS.filter((k) => p.caps[k] !== "unsupported").length;

export const LEVEL_LABEL: Record<Level, string> = {
  emulated: "emulated",
  native: "native",
  unsupported: "unsupported",
};

/**
 * Providers whose adapter targets a product still in beta/preview — surfaced as a
 * "Beta" badge next to the adapter's name. Keyed by provider id (the same id as
 * the page's `icon` frontmatter).
 */
export const BETA_PROVIDERS: ReadonlySet<string> = new Set([
  "agentos",
  "microsandbox",
  "microsandbox-cloud",
  "railway",
  "together",
]);

/** The live record for one adapter id, or null when it has none. */
export const liveVerification = (id: string): LiveVerification | null =>
  GEN[id]?.verified ?? null;

/** One line for a record: "verified live 2026-12-12 (41 checks passed)". */
export const describeLiveVerification = (v: LiveVerification): string => {
  if ((v.failed ?? 0) > 0) {
    const last = v.lastVerified
      ? `last verified ${v.lastVerified}`
      : "no passing live run";
    const since = `failing since ${v.failingSince ?? v.date ?? "unknown"}`;
    const names = v.failures?.length ? `: ${v.failures.join(", ")}` : "";
    return `${last} · ${since} (${v.failed} failed${names})`;
  }
  if (v.date === null || v.passed === null) {
    return "verified live in an earlier run (no dated record)";
  }
  const skipped = v.skipped ? `, ${v.skipped} skipped` : "";
  return `verified live ${v.date} (${v.passed} checks passed${skipped})`;
};
