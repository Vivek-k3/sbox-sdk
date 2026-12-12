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
  /**
   * Send the API key even when the base URL is not https (and not loopback).
   * Default false: the authenticated call is skipped instead.
   */
  allowInsecure?: boolean;
}

const LIVE_PREFIX = "sbox_live_";
/** Matches `engines.node` in package.json (>=20.10.0). */
const MIN_NODE_MAJOR = 20;
const MIN_NODE_MINOR = 10;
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

function isTimeout(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

function describeError(error: unknown, key: string | undefined): string {
  if (isTimeout(error)) {
    return "timed out";
  }
  const message = scrub(
    error instanceof Error ? error.message : String(error),
    key
  );
  // undici reports "fetch failed" and keeps the real reason (ECONNREFUSED,
  // ENOTFOUND, ...) on `cause.code`.
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code)
    ? `${message} (${code})`
    : message;
}

/** Text from the network, made safe to print: key scrubbed, one line, bounded. */
function cleanText(text: string, key: string | undefined): string {
  return scrub(text, key)
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 300);
}

interface BaseTarget {
  /** Base URL without userinfo or a trailing slash. Safe to print. */
  display: string;
  /** True when the URL carried a username or password (they are never sent). */
  hadCredentials: boolean;
  /** Not https, and not a loopback host: a key sent there is readable on the wire. */
  insecure: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(h)
  );
}

function parseBase(raw: string): BaseTarget | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  const hadCredentials = Boolean(url.username || url.password);
  let display = raw;
  if (hadCredentials) {
    url.username = "";
    url.password = "";
    display = url.href;
  }
  return {
    display: display.replace(/\/$/, ""),
    hadCredentials,
    insecure: url.protocol !== "https:" && !isLoopbackHost(url.hostname),
  };
}

function ms(n: number): number {
  return Math.round(n);
}

function checkNode(version: string): DoctorCheck {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  const ok =
    major > MIN_NODE_MAJOR ||
    (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    id: "node",
    message: ok
      ? `node ${version}`
      : `node ${version} (requires >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR})`,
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
  target: BaseTarget,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number
): Promise<DoctorCheck> {
  const baseUrl = target.display;
  // Health lives at the origin root. The key is deliberately not sent.
  const url = new URL("/healthz", baseUrl).href;
  const notes: string[] = [];
  if (target.insecure) {
    notes.push(
      "SBOX_BASE_URL is not https: your API key would be sent unencrypted"
    );
  }
  if (target.hadCredentials) {
    notes.push("the username and password in SBOX_BASE_URL are ignored");
  }
  const note = notes.length > 0 ? `. Warning: ${notes.join("; ")}` : "";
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
          ? `${url} timed out after ${timeoutMs} ms${note}`
          : `${url} is unreachable: ${reason}${note}`,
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
      message: `gateway reachable at ${baseUrl} (${latencyMs} ms)${note}`,
      status: notes.length > 0 ? "warn" : "ok",
    };
  }
  if (res.status === 404) {
    return {
      id: "gateway",
      httpStatus: res.status,
      latencyMs,
      message: `${baseUrl} answered but has no /healthz (a self-hosted gateway?). Continuing (${latencyMs} ms)${note}`,
      status: "warn",
    };
  }
  return {
    id: "gateway",
    httpStatus: res.status,
    latencyMs,
    message: `${url} answered HTTP ${res.status} (${latencyMs} ms)${note}`,
    status: "fail",
  };
}

interface AuthResult {
  check: DoctorCheck;
  session?: SessionInfo;
  /** The gateway accepted the key but the account has no provider connected. */
  noProvider?: { link?: string };
}

const NO_PROVIDER_PATTERN = /no providers connected|no enabled providers/i;

/** `{ error: { code, message } }` from a non-2xx body, key scrubbed. */
async function readWireError(
  res: Response,
  key: string
): Promise<{ code?: string; message?: string }> {
  try {
    const wire = decode<{ error?: { code?: unknown; message?: unknown } }>(
      await res.text()
    ).error;
    return {
      code: typeof wire?.code === "string" ? wire.code : undefined,
      message:
        typeof wire?.message === "string"
          ? cleanText(wire.message, key) || undefined
          : undefined,
    };
  } catch {
    // Not a protocol error body, or the body stalled until the timeout.
    return {};
  }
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
    const rawRetryAfter = res.headers.get(RETRY_AFTER_HEADER);
    const retryAfter = rawRetryAfter ? cleanText(rawRetryAfter, key) : null;
    if (httpStatus === 401 || httpStatus === 429) {
      await res.body?.cancel().catch(() => undefined);
    }
    let message: string;
    if (httpStatus === 401) {
      message =
        "key invalid or revoked (HTTP 401): create a new key in the dashboard";
    } else if (httpStatus === 429) {
      message = `rate limited (HTTP 429)${retryAfter ? `, retry after ${retryAfter}s` : ""}`;
    } else {
      const wire = await readWireError(res, key);
      if (
        httpStatus === 400 &&
        wire.code === "Validation" &&
        wire.message &&
        NO_PROVIDER_PATTERN.test(wire.message)
      ) {
        // The key was accepted: the gateway got as far as routing.
        const link = wire.message
          .match(/https?:\/\/[^\s)"']+/)?.[0]
          ?.replace(/[.,;:]+$/, "");
        return {
          check: {
            id: "auth",
            httpStatus,
            latencyMs,
            message: `key accepted (${latencyMs} ms)`,
            status: "ok",
          },
          noProvider: { link },
        };
      }
      message =
        httpStatus === 403
          ? "blocked before reaching the gateway (HTTP 403): check your proxy or firewall"
          : `gateway answered HTTP ${httpStatus}`;
      if (wire.message) {
        message += `: ${wire.message}`;
      }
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
    const body = decode<SessionInfo>(await res.text());
    if (typeof body !== "object" || body === null) {
      throw new TypeError("not an object");
    }
    session = body;
  } catch (error) {
    return {
      check: {
        id: "auth",
        httpStatus,
        latencyMs,
        message: isTimeout(error)
          ? `session response timed out after ${timeoutMs} ms`
          : "gateway answered but the session response was not valid",
        status: "fail",
      },
    };
  }
  if (session.protocol === undefined || session.protocol === null) {
    return {
      check: {
        id: "auth",
        httpStatus,
        latencyMs,
        message: `${baseUrl} is not a sbox gateway (the session response has no protocol)`,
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
  why: string,
  noProvider?: { link?: string },
  key?: string
): DoctorCheck {
  if (noProvider) {
    return {
      id: "routes",
      message: `no provider connected: ${noProvider.link ? `add one at ${noProvider.link}` : "add a provider key in the dashboard"}`,
      status: "warn",
    };
  }
  if (!session) {
    return {
      id: "routes",
      message: `routes check skipped (${why})`,
      status: "skip",
    };
  }
  // Route names come from the server: scrub them like any other network text,
  // so a gateway that echoes the key never gets it printed.
  const routes = Array.isArray(session.routes)
    ? session.routes.map((r) => cleanText(String(r), key))
    : undefined;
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
  const rawBase = (env.SBOX_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, "");
  const target = parseBase(rawBase);
  const nodeCheck = checkNode(opts.nodeVersion ?? process.versions.node);

  if (!target) {
    // Never echo userinfo from a URL we could not even parse.
    const shown = rawBase.replace(/\/\/[^/@]*@/, "//");
    const checks: DoctorCheck[] = [
      nodeCheck,
      checkKey(key),
      {
        id: "gateway",
        message: `SBOX_BASE_URL is not a valid URL: ${shown}`,
        status: "fail",
      },
      {
        id: "auth",
        message: "key check skipped (gateway unreachable)",
        status: "skip",
      },
      checkRoutes(undefined, "gateway unreachable"),
    ];
    return { baseUrl: shown, checks, ok: false };
  }

  const baseUrl = target.display;
  const gateway = await checkGateway(target, fetchImpl, now, timeoutMs);
  const checks: DoctorCheck[] = [nodeCheck, checkKey(key), gateway];

  let session: SessionInfo | undefined;
  let noProvider: { link?: string } | undefined;
  let skipReason = "no API key";
  const blockInsecure = target.insecure && !opts.allowInsecure;
  if (key && gateway.status !== "fail" && !blockInsecure) {
    const result = await checkAuth(baseUrl, key, fetchImpl, now, timeoutMs);
    checks.push(result.check);
    session = result.session;
    noProvider = result.noProvider;
    skipReason = "key not accepted";
  } else {
    if (key) {
      skipReason =
        gateway.status === "fail"
          ? "gateway unreachable"
          : "insecure base URL: pass --allow-insecure to send the key anyway";
    }
    checks.push({
      id: "auth",
      message: `key check skipped (${skipReason})`,
      status: "skip",
    });
  }
  checks.push(checkRoutes(session, skipReason, noProvider, key));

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
