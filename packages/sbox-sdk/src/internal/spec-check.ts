/**
 * Create-time checks driven by a provider's declared `limits` and
 * `specSupport`, so a bad spec fails the same way on every provider, before
 * any network call.
 */
import { specFieldsSet } from "./capabilities.js";
import type {
  IdempotencyMode,
  ResolvedCapabilityFlags,
  SpecField,
} from "./capabilities.js";
import { NotSupportedError, SandboxError } from "./errors.js";
import type { SandboxErrorCode } from "./errors.js";
import type { ResolvedSandboxSpec } from "./types.js";

const FIELD_PATH: Record<SpecField, string> = {
  diskMB: "resources.diskMB",
  gpu: "resources.gpu",
  idleTimeoutMs: "lifecycle.idleTimeoutMs",
  maxAgeMs: "lifecycle.maxAgeMs",
  memoryMB: "resources.memoryMB",
  shmMB: "resources.shmMB",
  vcpus: "resources.vcpus",
};

/** Throw `Validation` past a declared limit; with `strict`, `NotSupported` on an ignored field. */
export function checkSpec(
  provider: string,
  flags: ResolvedCapabilityFlags,
  spec: ResolvedSandboxSpec,
  strict: boolean
): void {
  const bad = (msg: string): SandboxError =>
    new SandboxError("Validation", msg, { provider, retryable: false });
  const { limits } = flags;

  const ports = new Set(spec.ports ?? []).size;
  if (limits.maxPorts !== undefined && ports > limits.maxPorts) {
    throw bad(
      `${provider} exposes at most ${limits.maxPorts} ports; spec.ports has ${ports}`
    );
  }

  const entries = Object.entries(spec.metadata ?? {});
  if (limits.maxLabels !== undefined && entries.length > limits.maxLabels) {
    throw bad(
      `${provider} allows at most ${limits.maxLabels} metadata entries; got ${entries.length}`
    );
  }
  for (const [k, v] of entries) {
    if (
      limits.maxLabelKeyLength !== undefined &&
      k.length > limits.maxLabelKeyLength
    ) {
      throw bad(
        `metadata key ${JSON.stringify(k)} is longer than ${provider}'s ${limits.maxLabelKeyLength}-character limit`
      );
    }
    if (
      limits.maxLabelValueLength !== undefined &&
      v.length > limits.maxLabelValueLength
    ) {
      throw bad(
        `metadata value for ${JSON.stringify(k)} is longer than ${provider}'s ${limits.maxLabelValueLength}-character limit`
      );
    }
  }

  if (strict) {
    for (const field of specFieldsSet(spec)) {
      if (flags.specSupport[field] === "ignored") {
        throw new NotSupportedError(provider, FIELD_PATH[field]);
      }
    }
  }
}

/**
 * Errors that prove a create made no sandbox, so retrying it is safe even
 * without idempotency. `QuotaExceeded` covers rate limits (HTTP 429).
 */
const NO_SANDBOX_MADE = new Set<SandboxErrorCode>([
  "QuotaExceeded",
  "Unauthorized",
  "NotSupported",
  "Validation",
  "ProviderNotFound",
]);

/** May a failed create be retried on the same provider? */
export function createRetryAllowed(
  mode: IdempotencyMode,
  error: SandboxError
): boolean {
  return mode !== "none" || NO_SANDBOX_MADE.has(error.code);
}
