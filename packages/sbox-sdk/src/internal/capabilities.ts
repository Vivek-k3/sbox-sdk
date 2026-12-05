/**
 * The single source of truth for what a provider can do. Each provider declares
 * a static `CapabilityMap` literal; from it we derive (A) type-level gating via
 * `Gated<>`, (B) the runtime read-model on `sandbox.capabilities`, and (C)
 * fail-fast enforcement via `assertCapability`.
 */
import { NotSupportedError, SandboxError } from "./errors.js";
import type { ResourceSpec } from "./types.js";

export type CapabilityLevel = "native" | "emulated" | "unsupported";

/** Static, declarative table per provider. Drives type-level + runtime gating. */
export interface CapabilityMap {
  // lifecycle
  list: CapabilityLevel;
  stop: CapabilityLevel;
  pause: CapabilityLevel;
  setTimeout: CapabilityLevel;
  // exec
  background: CapabilityLevel;
  streaming: CapabilityLevel;
  killProcess: CapabilityLevel;
  pty: CapabilityLevel;
  stdin: CapabilityLevel;
  // filesystem
  filesWatch: CapabilityLevel;
  filesUpload: CapabilityLevel;
  // code interpreter
  codeInterpreter: CapabilityLevel;
  statefulKernel: CapabilityLevel;
  // network
  exposePort: CapabilityLevel;
  privatePreview: CapabilityLevel;
  egressControl: CapabilityLevel;
  ssh: CapabilityLevel;
  proxiedFetch: CapabilityLevel;
  // snapshot
  snapshot: CapabilityLevel;
  fork: CapabilityLevel;
  volumes: CapabilityLevel;
  // build
  /** Programmatic template/image build in the user's own account. */
  templateBuild: CapabilityLevel;
  // meta
  gpu: CapabilityLevel;
  region: CapabilityLevel;
  secretsVault: CapabilityLevel;
  metrics: CapabilityLevel;
}

export type CapabilityName = keyof CapabilityMap;

export type PreviewModel =
  | "subdomain"
  | "tunnel"
  | "declaredPorts"
  | "wildcardDNS"
  | "ip"
  | "none";

/** Where a template can come from (see `TemplateSource`). */
export type TemplateSourceKind = "dockerfile" | "image" | "snapshot";

/** Behavioral flags that aren't present/absent — they change semantics. */
export interface CapabilityFlags {
  preservesMemoryOnPause: boolean;
  preservesDiskOnStop: boolean;
  /** false => core wraps exec in `sh -c 'cd <cwd> && KEY=v <cmd>'`. */
  perCommandEnvCwd: boolean;
  /** false => core synthesizes exit code via `; echo __sbox_rc=$?`. */
  exitCodeNative: boolean;
  /**
   * true => the core hands buffered stdin (string/bytes; a stream is drained
   * first) to the adapter's `exec` and `spawn`, which must then accept it,
   * instead of piping it in via `printf <b64> | base64 -d`. Avoids the
   * command-line size limit for large inputs. Defaults to false.
   */
  stdinNative?: boolean;
  previewModel: PreviewModel;
  /**
   * true when a PRIVATE preview can be opened from a browser, including a
   * WebSocket (auth via query-string token or signed URL, not a header).
   * Defaults to false.
   */
  previewBrowserAuth?: boolean;
  /**
   * true when resume/restore hands back a NEW sandbox id (Together, Morph).
   * Callers must re-read `sandbox.id` after `resume()`. Defaults to false.
   */
  resumeChangesId?: boolean;
  /** Template sources `templates.build()` accepts. Defaults to `[]`. */
  templateSources?: readonly TemplateSourceKind[];
  /**
   * Egress modes `setEgressPolicy` accepts when `egressControl` is declared.
   * Defaults to all three; on/off-only providers (docker) omit "allow-list".
   */
  egressModes?: readonly EgressMode[];
  /**
   * How safely `create()` can be retried with the same `idempotencyKey`.
   * - `"exact"`: the provider guarantees one sandbox per key (a server-side
   *   token or a unique name, so a racing retry gets a conflict, not a twin).
   * - `"best-effort"`: a retry looks the key up (list by metadata) before
   *   creating; a retry racing the first attempt can still make a second one.
   * - `"none"`: no protection. The core retries a create only after errors
   *   that prove no sandbox was made.
   *
   * Defaults to `"none"`.
   */
  idempotency?: IdempotencyMode;
  /**
   * How each sizing and lifecycle field of `SandboxSpec` is applied. Fields
   * left out default to `"exact"`. See `SpecSupport`.
   */
  specSupport?: Partial<SpecSupport>;
  /** Hard limits the provider enforces on a create. See `ProviderLimits`. */
  limits?: ProviderLimits;
  /**
   * What each `spec.size` preset means on this provider. Declare it only for
   * fixed-tier providers: the list is then complete, and a preset left out
   * is rejected. Defaults to `DEFAULT_SIZES`.
   */
  sizes?: Partial<Record<SizePreset, ResourceSpec>>;
}

/** Named sandbox sizes for `spec.size`. */
export type SizePreset = "small" | "medium" | "large" | "xlarge";

export const SIZE_PRESETS: readonly SizePreset[] = [
  "small",
  "medium",
  "large",
  "xlarge",
];

/** The size ladder used when a provider declares no `sizes` of its own. */
export const DEFAULT_SIZES: Readonly<Record<SizePreset, ResourceSpec>> = {
  large: { diskMB: 40_960, memoryMB: 8192, vcpus: 4 },
  medium: { diskMB: 20_480, memoryMB: 4096, vcpus: 2 },
  small: { diskMB: 10_240, memoryMB: 2048, vcpus: 1 },
  xlarge: { diskMB: 81_920, memoryMB: 16_384, vcpus: 8 },
};

/**
 * Resources for `size` on a provider, with the caller's explicit `resources`
 * winning field by field. Throws `Validation` for a preset the provider lacks.
 */
export function expandSize(
  provider: string,
  sizes: Partial<Record<SizePreset, ResourceSpec>>,
  size: SizePreset,
  explicit: ResourceSpec | undefined
): ResourceSpec {
  const preset = sizes[size];
  if (!preset) {
    const offered = SIZE_PRESETS.filter((s) => sizes[s]);
    throw new SandboxError(
      "Validation",
      `${provider} has no "${size}" size (offers ${offered.map((s) => `"${s}"`).join(", ") || "none"})`,
      { provider, retryable: false }
    );
  }
  const out: ResourceSpec = { ...preset };
  for (const [k, v] of Object.entries(explicit ?? {})) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export type EgressMode = "allow-all" | "block-all" | "allow-list";

export type IdempotencyMode = "exact" | "best-effort" | "none";

/**
 * How a provider applies one `SandboxSpec` field:
 * - `"exact"`: applied as given.
 * - `"approximate"`: applied, but rounded up, snapped to a fixed size/plan,
 *   or mapped onto the nearest native setting (see `ProviderLimits`).
 * - `"ignored"`: accepted, with no effect. `strictSpec` turns it into an error.
 * - `"rejected"`: `create()` throws when the field is set.
 */
export type SpecFidelity = "exact" | "approximate" | "ignored" | "rejected";

/** Per-field `SpecFidelity` for sizing (`resources.*`) and `lifecycle.*`. */
export interface SpecSupport {
  vcpus: SpecFidelity;
  memoryMB: SpecFidelity;
  diskMB: SpecFidelity;
  shmMB: SpecFidelity;
  /** `resources.gpu` and `resources.gpuCount`. */
  gpu: SpecFidelity;
  idleTimeoutMs: SpecFidelity;
  maxAgeMs: SpecFidelity;
}

export type SpecField = keyof SpecSupport;

/**
 * Provider-enforced limits. An omitted field means no known limit. Label
 * limits count the `metadata` entries a caller can set (keys the adapter
 * reserves for itself are already subtracted).
 */
export interface ProviderLimits {
  /** Ports in `spec.ports` (and exposed at once). */
  maxPorts?: number;
  /** Entries in `spec.metadata`. */
  maxLabels?: number;
  maxLabelKeyLength?: number;
  maxLabelValueLength?: number;
  /** `lifecycle.idleTimeoutMs` is rounded up to a multiple of this. */
  idleTimeoutStepMs?: number;
  /** Shorter idle timeouts are raised to this. */
  minIdleTimeoutMs?: number;
  /** `lifecycle.maxAgeMs` (and `setTimeout`) is rounded up to a multiple of this. */
  maxAgeStepMs?: number;
  /** Shorter max ages are raised to this. */
  minMaxAgeMs?: number;
}

/** Flags with every optional field resolved to its default. */
export type ResolvedCapabilityFlags = Omit<
  Required<CapabilityFlags>,
  "specSupport" | "sizes"
> & {
  specSupport: SpecSupport;
  sizes: Partial<Record<SizePreset, ResourceSpec>>;
};

/** Runtime read-model surfaced on every sandbox + client. */
export interface Capabilities {
  readonly map: Readonly<CapabilityMap>;
  readonly flags: Readonly<ResolvedCapabilityFlags>;
}

/** Gated sub-API: the real interface when supported/emulated, else `undefined`. */
export type Gated<L extends CapabilityLevel, API> = L extends "unsupported"
  ? undefined
  : API;

const ALL_CAPABILITY_NAMES: readonly CapabilityName[] = [
  "list",
  "stop",
  "pause",
  "setTimeout",
  "background",
  "streaming",
  "killProcess",
  "pty",
  "stdin",
  "filesWatch",
  "filesUpload",
  "codeInterpreter",
  "statefulKernel",
  "exposePort",
  "privatePreview",
  "egressControl",
  "ssh",
  "proxiedFetch",
  "snapshot",
  "fork",
  "volumes",
  "templateBuild",
  "gpu",
  "region",
  "secretsVault",
  "metrics",
];

const DEFAULT_FLAGS: ResolvedCapabilityFlags = {
  exitCodeNative: true,
  stdinNative: false,
  perCommandEnvCwd: true,
  preservesDiskOnStop: false,
  preservesMemoryOnPause: false,
  previewBrowserAuth: false,
  previewModel: "none",
  resumeChangesId: false,
  templateSources: [],
  egressModes: ["allow-all", "block-all", "allow-list"],
  idempotency: "none",
  limits: {},
  sizes: DEFAULT_SIZES,
  specSupport: {
    diskMB: "exact",
    gpu: "exact",
    idleTimeoutMs: "exact",
    maxAgeMs: "exact",
    memoryMB: "exact",
    shmMB: "exact",
    vcpus: "exact",
  },
};

/** A baseline map of all-`unsupported`, for providers to spread overrides onto. */
export function baseCapabilities(): CapabilityMap {
  const map = {} as CapabilityMap;
  for (const name of ALL_CAPABILITY_NAMES) {
    map[name] = "unsupported";
  }
  return map;
}

export function defaultFlags(
  overrides: Partial<CapabilityFlags> = {}
): ResolvedCapabilityFlags {
  return resolveFlags(overrides);
}

/** Fill every optional flag with its default. */
export function resolveFlags(
  flags: Partial<CapabilityFlags>
): ResolvedCapabilityFlags {
  const out = { ...DEFAULT_FLAGS };
  for (const [k, v] of Object.entries(flags)) {
    if (v !== undefined) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  out.specSupport = { ...DEFAULT_FLAGS.specSupport, ...flags.specSupport };
  out.limits = { ...flags.limits };
  out.sizes = { ...(flags.sizes ?? DEFAULT_SIZES) };
  return out;
}

const FIDELITY_RANK: Record<SpecFidelity, number> = {
  approximate: 2,
  exact: 3,
  ignored: 1,
  rejected: 0,
};

/** The weaker of two fidelities (exact > approximate > ignored > rejected). */
export function weakerFidelity(a: SpecFidelity, b: SpecFidelity): SpecFidelity {
  return FIDELITY_RANK[a] <= FIDELITY_RANK[b] ? a : b;
}

const IDEMPOTENCY_RANK: Record<IdempotencyMode, number> = {
  "best-effort": 1,
  exact: 2,
  none: 0,
};

/** The weaker of two idempotency modes (exact > best-effort > none). */
export function weakerIdempotency(
  a: IdempotencyMode,
  b: IdempotencyMode
): IdempotencyMode {
  return IDEMPOTENCY_RANK[a] <= IDEMPOTENCY_RANK[b] ? a : b;
}

/** `SpecSupport` fields a spec actually sets. */
export function specFieldsSet(spec: {
  resources?: {
    vcpus?: number;
    memoryMB?: number;
    diskMB?: number;
    shmMB?: number;
    gpu?: string;
    gpuCount?: number;
  };
  lifecycle?: { idleTimeoutMs?: number; maxAgeMs?: number };
}): SpecField[] {
  const r = spec.resources ?? {};
  const l = spec.lifecycle ?? {};
  const out: SpecField[] = [];
  if (r.vcpus !== undefined) {
    out.push("vcpus");
  }
  if (r.memoryMB !== undefined) {
    out.push("memoryMB");
  }
  if (r.diskMB !== undefined) {
    out.push("diskMB");
  }
  if (r.shmMB !== undefined) {
    out.push("shmMB");
  }
  if (r.gpu !== undefined || r.gpuCount !== undefined) {
    out.push("gpu");
  }
  if (l.idleTimeoutMs !== undefined) {
    out.push("idleTimeoutMs");
  }
  if (l.maxAgeMs !== undefined) {
    out.push("maxAgeMs");
  }
  return out;
}

/** Build a frozen runtime read-model from a provider's static declaration. */
export function freezeCapabilities(
  map: CapabilityMap,
  flags: CapabilityFlags
): Capabilities {
  return {
    flags: Object.freeze(resolveFlags(flags)),
    map: Object.freeze({ ...map }),
  };
}

export function isCapable(caps: Capabilities, name: CapabilityName): boolean {
  return caps.map[name] !== "unsupported";
}

/** Throw NotSupportedError up front if a capability is unsupported. */
export function assertCapability(
  provider: string,
  caps: Capabilities,
  name: CapabilityName,
  feature: string = name
): void {
  if (caps.map[name] === "unsupported") {
    throw new NotSupportedError(provider, feature);
  }
}
