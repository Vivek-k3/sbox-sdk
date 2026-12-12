/**
 * `sbox-sdk/adapter` — the authoring kit for provider adapters. Implement
 * `SandboxProvider` and return it from a factory wrapped in `defineProvider`.
 * Everything an adapter needs (contract types, capability helpers, the error
 * taxonomy, and shell-emulation helpers) is re-exported from here.
 */
import type { CapabilityMap } from "../internal/capabilities.js";
import type { SandboxProvider } from "../internal/types.js";

/**
 * The emitted factory signature: `opts` is optional when `Opts` is declared
 * as `Options | undefined` (impls that default it, `(opts = {}) => ...`) and
 * required for a bare `Options`.
 */
type EmittedFactory<
  Caps extends CapabilityMap,
  Raw,
  Opts,
> = undefined extends Opts
  ? (opts?: Exclude<Opts, undefined>) => SandboxProvider<Caps, Raw>
  : (opts: Opts) => SandboxProvider<Caps, Raw>;

/** Typed-identity wrapper so a provider factory infers its Caps/Raw/Opts. */
export function defineProvider<Caps extends CapabilityMap, Raw, Opts>(
  factory: (opts: Opts) => SandboxProvider<Caps, Raw>
): EmittedFactory<Caps, Raw, Opts> {
  return factory as unknown as EmittedFactory<Caps, Raw, Opts>;
}

// ---- contract + result/option types ----
export type {
  SandboxProvider,
  DriverHandle,
  DriverExec,
  DriverProcess,
  CallContext,
  MaybePromise,
  SandboxSpec,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxState,
  ResourceSpec,
  VolumeMount,
  SecretRef,
  ExecOptions,
  ExecResult,
  OutputEvent,
  ProcessInfo,
  FileBody,
  FileType,
  FileInfo,
  DirEntry,
  StoredFile,
  FsEvent,
  Preview,
  EgressPolicy,
  SshCredentials,
  KernelContext,
  RichResult,
  CodeExecution,
  SnapshotRef,
  SnapshotOptions,
  ListFilter,
  LifecyclePolicy,
  PreviewAuth,
  EgressRule,
  EgressInjection,
  DriverPty,
  DriverTemplates,
  DriverVolumes,
  PtyOptions,
  TemplateSpec,
  TemplateSource,
  TemplateContext,
  TemplateRef,
  TemplateBuildEvent,
  VolumeSpec,
  VolumeInfo,
  SandboxMetrics,
} from "../internal/types.js";

// ---- capability helpers + types ----
export {
  baseCapabilities,
  defaultFlags,
  freezeCapabilities,
  isCapable,
  assertCapability,
  resolveFlags,
  DEFAULT_SIZES,
  SIZE_PRESETS,
  expandSize,
} from "../internal/capabilities.js";
export type {
  CapabilityMap,
  CapabilityLevel,
  CapabilityName,
  CapabilityFlags,
  Capabilities,
  PreviewModel,
  ResolvedCapabilityFlags,
  TemplateSourceKind,
  EgressMode,
  IdempotencyMode,
  ProviderLimits,
  SpecFidelity,
  SpecField,
  SpecSupport,
  SizePreset,
} from "../internal/capabilities.js";

// ---- error taxonomy ----
export {
  SandboxError,
  NotSupportedError,
  ProviderNotFoundError,
  AllProvidersFailedError,
  isRetryableStatus,
  isRetryableError,
} from "../internal/errors.js";
export type {
  SandboxErrorCode,
  SandboxErrorInit,
  ProviderAttempt,
} from "../internal/errors.js";

// ---- shell-emulation helpers (for exec-over-transport adapters) ----
export {
  shellQuote,
  joinCmd,
  buildExecCommand,
  parseLsOutput,
  parseStatOutput,
  EXIT_MARKER,
  assertEnvKeys,
} from "../internal/shell.js";

// ---- tail-based live streaming (for fire-once exec transports) ----
export {
  createTailStreamer,
  resolveTailStreaming,
} from "../internal/tail-exec.js";
export type {
  ResolvedTailStreaming,
  TailStreamer,
  TailStreamerConfig,
  TailStreamingMode,
  TailStreamingOptions,
  TailTransport,
} from "../internal/tail-exec.js";

// ---- template helpers (cache key, context loading, tar, Dockerfile parse) ----
export {
  templateCacheKey,
  loadTemplateContext,
  tarContext,
  parseDockerfile,
  defaultTemplateName,
} from "../internal/templates.js";
export type { DockerInstruction } from "../internal/templates.js";

// ---- naming (emulated get-or-create) ----
export { SBOX_NAME_KEY } from "../internal/constants.js";

// ---- Dockerfile instruction helpers (for step-list template builders) ----
export {
  argList,
  joinPath,
  parseEnvArgs,
  resolveCopy,
  shellForm,
  splitFlags,
  splitShellWords,
  substituteArgs,
} from "../internal/dockerfile.js";
export type { ResolvedCopy } from "../internal/dockerfile.js";

// ---- preview helpers ----
export { normalizePreview, browserUrl } from "../internal/preview.js";
export type { BuiltExec } from "../internal/shell.js";

// ---- runtime probe ----
export { detectRuntime, hasFetch } from "../internal/runtime.js";
export type { Runtime } from "../internal/runtime.js";

// ---- stream bridge (push callbacks -> AsyncIterable<OutputEvent>) ----
export { AsyncQueue, numExit } from "../internal/stream.js";

// ---- encoding helpers (exec-over-text fs) ----
export { base64ToBytes, bytesToBase64 } from "../internal/encoding.js";
