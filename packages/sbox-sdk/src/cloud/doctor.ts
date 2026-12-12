/**
 * `sbox doctor cloud`: a one-command self-check for Sandbox Cloud setup.
 *
 * Runs, in order: Node version, API key, gateway reachability, key acceptance,
 * and the routes the account can use. It never creates a sandbox, and it never
 * prints the API key: only its last four characters and whether it has the
 * `sbox_live_` prefix.
 *
 * Everything the checks touch (fetch, env, clock, Node version) is injectable
 * so the whole thing is testable without a network.
 */
import { DEFAULT_BASE_URL } from "./index.js";
import {
  PROTOCOL_VERSION,
  REQUIRES_HEADER,
  RETRY_AFTER_HEADER,
  decode,
} from "./protocol.js";
import type { SessionInfo } from "./protocol.js";

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  id: "node" | "apiKey" | "gateway" | "auth" | "routes";
  status: CheckStatus;
  message: string;
  /** Round-trip time of the request this check made, when it made one. */
  latencyMs?: number;
  /** Last four characters of the API key. Never the key itself. */
  keyLast4?: string;
  /** Whether the key starts with `sbox_live_`. */
  liveKey?: boolean;
  /** HTTP status the gateway answered with, when it answered. */
  httpStatus?: number;
  /** Route names the account can use. */
  routes?: string[];
}

export interface DoctorReport {
  /** False when any check failed (warnings and skips do not count). */
  ok: boolean;
  baseUrl: string;
  checks: DoctorCheck[];
}

export interface CloudDoctorOptions {
  /** Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Default `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Default `process.versions.node`. */
  nodeVersion?: string;
  /** Millisecond clock. Default `performance.now`. */
  now?: () => number;
  /** Per-request timeout. Default 10 000 ms. */
  timeoutMs?: number;
}

const LIVE_PREFIX = "sbox_live_";
const MIN_NODE_MAJOR = 20;
const DEFAULT_TIMEOUT_MS = 10_000;
/** Keys shorter than this are not worth showing any characters of. */
const MIN_KEY_LENGTH_FOR_SUFFIX = 12;

const SYMBOL: Record<CheckStatus, string> = {
  fail: "✖",
  ok: "✔",
  skip: "-",
  warn: "⚠",
};

/** Replace every occurrence of the key in text that may have come from outside. */
function scrub(text: string, key: string | undefined): string {
  return key ? text.split(key).join("[redacted]") : text;
}

function describeError(error: unknown, key: string | undefined): string {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return "timed out";
  }
  const message = error instanceof Error ? error.message : String(error);
  return scrub(message, key);
}

function ms(n: number): number {
  return Math.round(n);
}

function checkNode(version: string): DoctorCheck {
  const major = Number(version.split(".")[0]);
  const ok = major >= MIN_NODE_MAJOR;
  return {
    id: "node",
    message: ok
      ? `node ${version}`
      : `node ${version} (requires >= ${MIN_NODE_MAJOR})`,
    status: ok ? "ok" : "fail",
  };
}

function checkKey(key: string | undefined): DoctorCheck {
  if (!key) {
    return {
      id: "apiKey",
      message:
        "no API key found: set SBOX_API_KEY (create one in the dashboard)",
      status: "fail",
    };
  }
  const liveKey = key.startsWith(LIVE_PREFIX);
  const last4 =
    key.length >= MIN_KEY_LENGTH_FOR_SUFFIX ? key.slice(-4) : undefined;
  const shown = last4 ? `, ends in ${last4}` : "";
  if (liveKey) {
    return {
      id: "apiKey",
      keyLast4: last4,
      liveKey,
      message: `SBOX_API_KEY is set${shown}, starts with ${LIVE_PREFIX}`,
      status: "ok",
    };
  }
  return {
    id: "apiKey",
    keyLast4: last4,
    liveKey,
    message: `SBOX_API_KEY is set${shown}, but does not start with ${LIVE_PREFIX} (a test key, or not an sbox key)`,
    status: "warn",
  };
}

async function checkGateway(
  baseUrl: string,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number
): Promise<DoctorCheck> {
  // Health lives at the origin root. The key is deliberately not sent.
  let url: string;
  try {
    url = new URL("/healthz", baseUrl).href;
  } catch {
    return {
      id: "gateway",
      message: `SBOX_BASE_URL is not a valid URL: ${baseUrl}`,
      status: "fail",
    };
  }
  const start = now();
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = describeError(error, undefined);
    return {
      id: "gateway",
      message:
        reason === "timed out"
          ? `${url} timed out after ${timeoutMs} ms`
          : `${url} is unreachable: ${reason}`,
      status: "fail",
    };
  }
  const latencyMs = ms(now() - start);
  await res.body?.cancel().catch(() => undefined);
  if (res.ok) {
    return {
      id: "gateway",
      httpStatus: res.status,
      latencyMs,
      message: `gateway reachable at ${baseUrl} (${latencyMs} ms)`,
      status: "ok",
    };
  }
  if (res.status === 404) {
    return {
      id: "gateway",
      httpStatus: res.status,
      latencyMs,
      message: `${baseUrl} answered but has no /healthz (a self-hosted gateway?). Continuing (${latencyMs} ms)`,
      status: "warn",
    };
  }
  return {
    id: "gateway",
    httpStatus: res.status,
    latencyMs,
    message: `${url} answered HTTP ${res.status} (${latencyMs} ms)`,
    status: "fail",
  };
}

interface AuthResult {
  check: DoctorCheck;
  session?: SessionInfo;
}

async function checkAuth(
  baseUrl: string,
  key: string,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number
): Promise<AuthResult> {
  const start = now();
  let res: Response;
  try {
    // The same call `cloud()` makes first. It reads account state only.
    res = await fetchImpl(`${baseUrl}/v1/session`, {
      body: "{}",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        [REQUIRES_HEADER]: "",
      },
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const reason = describeError(error, key);
    return {
      check: {
        id: "auth",
        message:
          reason === "timed out"
            ? `session request timed out after ${timeoutMs} ms`
            : `session request failed: ${reason}`,
        status: "fail",
      },
    };
  }
  const latencyMs = ms(now() - start);
  const httpStatus = res.status;

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    const retryAfter = res.headers.get(RETRY_AFTER_HEADER);
    let message: string;
    if (httpStatus === 401) {
      message =
        "key invalid or revoked (HTTP 401): create a new key in the dashboard";
    } else if (httpStatus === 403) {
      message =
        "key lacks access (HTTP 403): check the key's project and workspace";
    } else if (httpStatus === 429) {
      message = `rate limited (HTTP 429)${retryAfter ? `, retry after ${retryAfter}s` : ""}`;
    } else {
      message = `gateway answered HTTP ${httpStatus}`;
    }
    return {
      check: {
        id: "auth",
        httpStatus,
        latencyMs,
        message: `${message} (${latencyMs} ms)`,
        status: "fail",
      },
    };
  }

  let session: SessionInfo;
  try {
    session = decode<SessionInfo>(await res.text());
  } catch {
    return {
      check: {
        id: "auth",
        httpStatus,
        latencyMs,
        message: "gateway answered but the session response was not valid",
        status: "fail",
      },
    };
  }
  if (session.protocol !== PROTOCOL_VERSION) {
    return {
      check: {
        id: "auth",
        httpStatus,
        latencyMs,
        message: `gateway speaks protocol v${session.protocol}; this SDK speaks v${PROTOCOL_VERSION}: update sbox-sdk`,
        status: "fail",
      },
    };
  }
  return {
    check: {
      id: "auth",
      httpStatus,
      latencyMs,
      message: `key accepted (${latencyMs} ms)`,
      status: "ok",
    },
    session,
  };
}

function checkRoutes(
  session: SessionInfo | undefined,
  why: string
): DoctorCheck {
  if (!session) {
    return {
      id: "routes",
      message: `routes check skipped (${why})`,
      status: "skip",
    };
  }
  const routes = Array.isArray(session.routes) ? session.routes : undefined;
  if (!routes) {
    return {
      id: "routes",
      message: "the gateway did not report routes",
      status: "warn",
    };
  }
  if (routes.length === 0) {
    return {
      id: "routes",
      message: "no routes configured: add a provider key in the dashboard",
      routes,
      status: "warn",
    };
  }
  return {
    id: "routes",
    message: `routes: ${routes.join(", ")}`,
    routes,
    status: "ok",
  };
}

/** Run every check in order and return the structured report. */
export async function runCloudDoctor(
  opts: CloudDoctorOptions = {}
): Promise<DoctorReport> {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? (() => performance.now());
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const key = env.SBOX_API_KEY || undefined;
  const baseUrl = (env.SBOX_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, "");

  const gateway = await checkGateway(baseUrl, fetchImpl, now, timeoutMs);
  const checks: DoctorCheck[] = [
    checkNode(opts.nodeVersion ?? process.versions.node),
    checkKey(key),
    gateway,
  ];

  let session: SessionInfo | undefined;
  let skipReason = "no API key";
  if (key && gateway.status !== "fail") {
    const result = await checkAuth(baseUrl, key, fetchImpl, now, timeoutMs);
    checks.push(result.check);
    session = result.session;
    skipReason = "key not accepted";
  } else {
    if (key) {
      skipReason = "gateway unreachable";
    }
    checks.push({
      id: "auth",
      message: `key check skipped (${skipReason})`,
      status: "skip",
    });
  }
  checks.push(checkRoutes(session, skipReason));

  return {
    baseUrl,
    checks,
    ok: !checks.some((c) => c.status === "fail"),
  };
}

/** The human-readable report, one line per check. */
export function formatDoctorReport(report: DoctorReport): string {
  const lines = ["sbox doctor cloud", ""];
  for (const c of report.checks) {
    lines.push(`  ${SYMBOL[c.status]} ${c.message}`);
  }
  lines.push("", `  ${report.ok ? "all checks passed" : "some checks failed"}`);
  return lines.join("\n");
}
