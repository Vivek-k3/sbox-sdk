/**
 * One normalized error taxonomy for every provider. Providers must never leak
 * their native SDK errors past the adapter boundary — they route through
 * `mapError` or `SandboxError.wrap()`.
 */

export type SandboxErrorCode =
  | "NotFound" // sandbox/process/file/snapshot id unknown
  | "Unauthorized" // bad/expired credentials
  | "Timeout" // op exceeded timeoutMs / TTL
  | "QuotaExceeded" // provider resource/billing limit
  | "NotSupported" // capability gap — thrown BEFORE any network call
  | "Conflict" // idempotency/state conflict (already running, duplicate create)
  | "ProviderNotFound" // unknown provider id
  | "Validation" // bad options (negative ttl, volume on a no-volume provider)
  | "AllProvidersFailed" // every route in the fallback chain failed
  | "Provider"; // catch-all: normalized provider/network failure

const RETRYABLE_CODES = new Set<SandboxErrorCode>([
  "Timeout",
  "QuotaExceeded",
  "Provider",
]);

export interface SandboxErrorInit {
  provider?: string;
  status?: number;
  cause?: unknown;
  retryable?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  /** Finer-grained cause within `code`, e.g. "budget" or "rate_limit". */
  reason?: string;
  /** How long the server asked callers to wait before retrying. */
  retryAfterMs?: number;
}

/** `reason` on a `QuotaExceeded` from a spend cap: retrying cannot help. */
export const BUDGET_REASON = "budget";

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  readonly provider?: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  /**
   * Finer-grained cause within `code`, when the source gives one. The sbox
   * gateway sends `"budget"` (a spend cap refused the create) or
   * `"rate_limit"` with `QuotaExceeded`. Other values may appear later.
   */
  readonly reason?: string;
  /** Milliseconds the server asked to wait (from `Retry-After`), if it did. */
  readonly retryAfterMs?: number;

  constructor(
    code: SandboxErrorCode,
    message: string,
    init: SandboxErrorInit = {}
  ) {
    super(`[sbox]${init.provider ? ` [${init.provider}]` : ""} ${message}`, {
      cause: init.cause,
    });
    this.name = "SandboxError";
    this.code = code;
    this.provider = init.provider;
    this.status = init.status;
    this.reason = init.reason;
    this.retryAfterMs = init.retryAfterMs;
    // A spend cap stays hit until someone raises it or the month rolls over.
    this.retryable =
      init.reason === BUDGET_REASON
        ? false
        : (init.retryable ?? RETRYABLE_CODES.has(code));
    this.timedOut = init.timedOut ?? code === "Timeout";
    this.aborted = init.aborted ?? false;
    Error.captureStackTrace?.(this, SandboxError);
  }

  /** Coerce any thrown value into a SandboxError (pass-through if already one). */
  static wrap(
    err: unknown,
    provider?: string,
    fallback: SandboxErrorCode = "Provider"
  ): SandboxError {
    if (err instanceof SandboxError) {
      return err;
    }
    if (err instanceof Error && err.name === "AbortError") {
      return new SandboxError("Timeout", err.message, {
        aborted: true,
        cause: err,
        provider,
      });
    }
    const message = err instanceof Error ? err.message : String(err);
    return new SandboxError(fallback, withPeerInstallHint(message, err), {
      cause: err,
      provider,
    });
  }
}

const MODULE_NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

/**
 * Node reports a missing optional peer as `Cannot find package '<name>'`
 * (ESM) or `Cannot find module '<name>'` (CJS). Name the fix the same way
 * `sbox doctor` does: append `— run: npm install <name>`.
 *
 * Only a real module-resolution failure on this host gets the hint: `cause`
 * must carry Node's `ERR_MODULE_NOT_FOUND`/`MODULE_NOT_FOUND` code. The same
 * words in a Dockerfile build log, guest stderr or a provider's error body
 * are about another machine, and advice to `npm install` here would be wrong.
 * Relative and absolute specifiers are internal, so they get no hint, and a
 * subpath (`pkg/sub`, `@scope/pkg/sub`) is reduced to its package.
 */
export function withPeerInstallHint(message: string, cause: unknown): string {
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== "string" || !MODULE_NOT_FOUND.has(code)) {
    return message;
  }
  const spec = /Cannot find (?:package|module) '([^']+)'/.exec(message)?.[1];
  if (!spec || spec.startsWith(".") || spec.startsWith("/")) {
    return message;
  }
  const parts = spec.split("/");
  const pkg = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
  return `${message} — run: npm install ${pkg}`;
}

/** Thrown synchronously by a namespace facade before any network call. */
export class NotSupportedError extends SandboxError {
  readonly feature: string;
  constructor(provider: string, feature: string) {
    super(
      "NotSupported",
      `'${feature}' is not supported by provider '${provider}'`,
      { provider, retryable: false }
    );
    this.name = "NotSupportedError";
    this.feature = feature;
  }
}

export class ProviderNotFoundError extends SandboxError {
  constructor(name: string, known: string[] = []) {
    super(
      "ProviderNotFound",
      `Unknown provider "${name}". Registered: ${known.join(", ") || "(none)"}`
    );
    this.name = "ProviderNotFoundError";
  }
}

export interface ProviderAttempt {
  provider: string;
  error: unknown;
}

export class AllProvidersFailedError extends SandboxError {
  readonly attempts: ProviderAttempt[];
  constructor(attempts: ProviderAttempt[]) {
    super(
      "AllProvidersFailed",
      `all providers failed: ${attempts.map((a) => a.provider).join(", ")}`,
      { cause: attempts }
    );
    this.name = "AllProvidersFailedError";
    this.attempts = attempts;
  }
}

/** Centralized HTTP-status retryability classifier. */
export function isRetryableStatus(status?: number): boolean {
  return (
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}

export function isRetryableError(err: unknown): err is SandboxError {
  return err instanceof SandboxError && err.retryable;
}

/** A create the sbox gateway refused because a spend cap is reached. */
export function isBudgetError(err: unknown): err is SandboxError {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === "QuotaExceeded" &&
    (err as { reason?: unknown }).reason === BUDGET_REASON
  );
}

/**
 * Parse an HTTP `Retry-After` value (delay-seconds or an HTTP date) into
 * milliseconds. Returns undefined when absent or unparseable; a date in the
 * past gives 0.
 */
export function parseRetryAfter(
  value: string | null | undefined,
  now: number = Date.now()
): number | undefined {
  const v = value?.trim();
  if (!v) {
    return undefined;
  }
  if (/^\d+$/.test(v)) {
    // A huge value overflows to Infinity: treat it as unparseable rather
    // than letting a non-finite delay reach the retry logic.
    const ms = Number(v) * 1000;
    return Number.isFinite(ms) ? ms : undefined;
  }
  // HTTP dates name a month ("Fri, 11 Dec 2026 ..."); Date.parse alone also
  // accepts bare numbers such as "-3" as years.
  const at = /[a-z]/i.test(v) ? Date.parse(v) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}
