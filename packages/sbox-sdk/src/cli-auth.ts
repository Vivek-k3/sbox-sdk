/**
 * `sbox login`, `sbox logout` and `sbox whoami`.
 *
 * `login` is OAuth device authorization (RFC 8628) against the platform
 * dashboard. It prints a short code, opens the approval page and polls until
 * the platform hands back a new `sbox_live_` key. The key is written with
 * `writeStoredApiKey`; it is never printed.
 *
 * Everything the platform sends is untrusted: URLs are checked before a
 * browser is launched, strings lose their control characters before they are
 * printed, and the key must look like a key before it is saved.
 */
import { spawn } from "node:child_process";
import { hostname as osHostname } from "node:os";

import type { CredentialOptions } from "./internal/credentials.js";
import {
  CredentialsError,
  credentialsPath,
  maskKey,
  removeStoredApiKey,
  resolveApiKey,
  writeStoredApiKey,
} from "./internal/credentials.js";

export const DEFAULT_PLATFORM_URL = "https://platform.sbox-sdk.dev";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
/** Consecutive failed polls (dropped, timed out, or 5xx) before giving up. */
const MAX_POLL_FAILURES = 3;
/** Attempts at `/api/device/code` when the platform answers 429. */
const MAX_CODE_ATTEMPTS = 3;
/** Longest `Retry-After` on the code request that is waited out. */
const MAX_CODE_RETRY_SECONDS = 60;
/** Per-request limit for both endpoints. */
export const REQUEST_TIMEOUT_MS = 15_000;
const MIN_INTERVAL_SECONDS = 1;
const MAX_INTERVAL_SECONDS = 60;
/** `setTimeout` overflows (and fires at once) at 2^31 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** What `sbox login` accepts as a key; anything else is never written. */
const KEY_PATTERN = /^sbox_live_[\w-]+$/;

export interface AuthIO {
  out: (message: string) => void;
  err: (message: string) => void;
}

const DEFAULT_IO: AuthIO = {
  err: (message) => process.stderr.write(`${message}\n`),
  out: (message) => process.stdout.write(`${message}\n`),
};

export interface AuthFlags {
  help: boolean;
  label?: string;
  noBrowser: boolean;
  platformUrl?: string;
}

export interface AuthDeps extends CredentialOptions {
  fetch?: typeof fetch;
  hostname?: () => string;
  io?: AuthIO;
  now?: () => number;
  openUrl?: (url: string) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
}

export interface AuthCommandOptions extends AuthDeps {
  help?: boolean;
  label?: string;
  noBrowser?: boolean;
  platformUrl?: string;
}

export type LoginOptions = AuthCommandOptions;

interface DeviceCodeResponse {
  device_code?: unknown;
  error?: unknown;
  error_description?: unknown;
  expires_in?: unknown;
  interval?: unknown;
  user_code?: unknown;
  verification_uri?: unknown;
  verification_uri_complete?: unknown;
}

interface DeviceTokenResponse {
  access_token?: unknown;
  error?: unknown;
  error_description?: unknown;
  interval?: unknown;
  key_id?: unknown;
  workspace?: { name?: unknown };
}

function seconds(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * C0/C1 controls, bidi marks and overrides, and line/paragraph separators:
 * everything that can move the cursor, rewrite earlier output or reorder text.
 */
function isUnprintable(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x20_0e ||
    code === 0x20_0f ||
    (code >= 0x20_28 && code <= 0x20_2e) ||
    (code >= 0x20_66 && code <= 0x20_69)
  );
}

/**
 * Make a server-provided string safe to print: control characters (which can
 * move the cursor or rewrite earlier lines), bidi overrides and line
 * separators are dropped, and the length is capped.
 */
export function printable(value: string, max = 200): string {
  let cleaned = "";
  for (const char of value) {
    if (!isUnprintable(char.codePointAt(0) ?? 0)) {
      cleaned += char;
    }
  }
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function messageOf(error: unknown): string {
  return printable(error instanceof Error ? error.message : String(error));
}

/** `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

/** `https:` anywhere; `http:` only for a loopback host. */
function schemeAllowed(url: URL): boolean {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopbackHost(url.hostname))
  );
}

/**
 * Platform origin from `--platform-url`, `SBOX_PLATFORM_URL`, or the default.
 * Throws unless it is an `https:` URL (`http:` is allowed for loopback hosts
 * so a local platform still works) without embedded credentials.
 */
export function platformUrl(
  flag: string | undefined,
  env: Record<string, string | undefined> = process.env
): string {
  const raw = (flag || env.SBOX_PLATFORM_URL || DEFAULT_PLATFORM_URL).trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`the platform URL '${printable(raw, 80)}' is not a URL`);
  }
  if (!schemeAllowed(url)) {
    throw new Error(
      `the platform URL must use https (http is only allowed for localhost), got '${printable(url.protocol)}'`
    );
  }
  if (url.username || url.password) {
    throw new Error("the platform URL must not contain a username or password");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** `<hostname> sbox CLI`, capped at the platform's 40 character label. */
export function deviceLabel(hostname: string): string {
  const label = `${hostname} sbox CLI`.replace(/\s+/g, " ").trim();
  return label.slice(0, 40);
}

/**
 * The URL to hand to a browser launcher, or `undefined` when it must not be
 * launched. It has to parse, use `https:` (`http:` for loopback) and sit on
 * the same host as the platform. The returned `href` always starts with
 * `http`, so it can never be read as a command-line flag.
 */
export function safeBrowserUrl(
  raw: string,
  platform: string
): string | undefined {
  let url: URL;
  let base: URL;
  try {
    url = new URL(raw);
    base = new URL(platform);
  } catch {
    return undefined;
  }
  if (!schemeAllowed(url) || url.username || url.password) {
    return undefined;
  }
  if (url.host !== base.host) {
    return undefined;
  }
  return url.href;
}

type Spawn = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: "ignore"; windowsHide?: boolean }
) => { on: (event: "error", cb: () => void) => unknown; unref: () => void };

/** The launcher command for `href` on `platform`. Never goes through a shell. */
export function browserCommand(
  href: string,
  platform: NodeJS.Platform = process.platform
): { args: string[]; command: string } {
  if (platform === "darwin") {
    return { args: [href], command: "open" };
  }
  if (platform === "win32") {
    // Not `cmd /c start`: cmd would parse `&` and `^` in the URL.
    return {
      args: ["url.dll,FileProtocolHandler", href],
      command: "rundll32",
    };
  }
  return { args: [href], command: "xdg-open" };
}

/**
 * Open a URL with the platform's browser launcher. A missing launcher is not
 * an error: the code and URL are already on screen. Only `http(s)` URLs are
 * launched, whatever the caller passes.
 */
export function openInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: Spawn = spawn as unknown as Spawn
): void {
  if (!/^https?:\/\//i.test(url)) {
    return;
  }
  const { args, command } = browserCommand(url, platform);
  try {
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The URL is printed either way.
  }
}

type AuthCommand = "login" | "logout" | "whoami";

/**
 * Parse the flags of an auth command. Throws on an unknown flag. Only `login`
 * takes `--no-browser`, `--platform-url` and `--label`; `logout` and `whoami`
 * never talk to the platform.
 */
export function parseAuthFlags(
  args: string[],
  command: AuthCommand = "login"
): AuthFlags {
  const flags: AuthFlags = { help: false, noBrowser: false };
  const login = command === "login";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (login && arg === "--no-browser") {
      flags.noBrowser = true;
    } else if (login && arg === "--platform-url") {
      const value = args[++i];
      if (!value) {
        throw new Error("--platform-url needs a value");
      }
      flags.platformUrl = value;
    } else if (login && arg.startsWith("--platform-url=")) {
      flags.platformUrl = arg.slice("--platform-url=".length);
    } else if (login && arg === "--label") {
      const value = args[++i];
      if (!value) {
        throw new Error("--label needs a value");
      }
      flags.label = value;
    } else if (login && arg.startsWith("--label=")) {
      flags.label = arg.slice("--label=".length);
    } else {
      throw new Error(`unknown option '${printable(arg, 60)}'`);
    }
  }
  return flags;
}

/** Parse a JSON object body; anything else is `undefined`. */
async function readJson<T>(res: Response): Promise<T | undefined> {
  // A body that stalls past the request timeout throws: a network failure.
  const raw = await res.text();
  try {
    const body: unknown = JSON.parse(raw);
    return body && typeof body === "object" ? (body as T) : undefined;
  } catch {
    return undefined;
  }
}

function retryAfterMs(res: Response, now: number): number | undefined {
  const header = res.headers.get("retry-after")?.trim();
  if (!header) {
    return undefined;
  }
  if (/^\d+$/.test(header)) {
    return Number(header) * 1000;
  }
  const at = /[a-z]/i.test(header) ? Date.parse(header) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Run the device flow and save the key. Returns a process exit code. All
 * messages go through `io`, which tests replace to capture output.
 */
export async function runLogin(opts: LoginOptions = {}): Promise<number> {
  const io = opts.io ?? DEFAULT_IO;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const rawSleep =
    opts.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const env = opts.env ?? process.env;

  let base: string;
  try {
    base = platformUrl(opts.platformUrl, env);
  } catch (error) {
    io.err(`sbox: ${messageOf(error)}`);
    return 1;
  }

  if (typeof fetchImpl !== "function") {
    io.err("sbox: this runtime has no fetch; use Node 20 or later");
    return 1;
  }

  // The code and approval page come from this host, so say which one it is.
  if (base !== DEFAULT_PLATFORM_URL) {
    io.out(`Signing in via ${printable(new URL(base).host)}`);
  }

  let label = opts.label;
  if (!label) {
    try {
      label = deviceLabel((opts.hostname ?? osHostname)());
    } catch {
      label = "sbox CLI";
    }
  }

  /** POST JSON with a timeout. Network failures and timeouts throw. */
  const post = async (
    path: string,
    payload: unknown
  ): Promise<{ body: unknown; res: Response }> => {
    const res = await fetchImpl(`${base}${path}`, {
      body: JSON.stringify(payload),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return { body: await readJson<Record<string, unknown>>(res), res };
  };

  let code: DeviceCodeResponse | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      const { body, res } = await post("/api/device/code", {
        client_name: label,
      });
      code = body as DeviceCodeResponse | undefined;
      if (res.status === 429) {
        const wait = retryAfterMs(res, now());
        if (
          wait !== undefined &&
          wait <= MAX_CODE_RETRY_SECONDS * 1000 &&
          attempt < MAX_CODE_ATTEMPTS
        ) {
          io.out(
            `The platform is busy; trying again in ${Math.ceil(wait / 1000)} s…`
          );
          await rawSleep(clamp(wait, 0, MAX_TIMER_MS));
          continue;
        }
        io.err(
          wait === undefined
            ? "sbox: the platform is rate limiting sign-in; try again in a minute"
            : `sbox: the platform is rate limiting sign-in; try again in ${Math.ceil(wait / 1000)} s`
        );
        return 1;
      }
      if (!res.ok) {
        const reason = text(code?.error_description);
        io.err(
          `sbox: could not start sign-in (${reason ? printable(reason) : `HTTP ${res.status}`})`
        );
        return 1;
      }
    } catch (error) {
      io.err(
        `sbox: could not reach ${printable(new URL(base).host)} (${messageOf(error)})`
      );
      return 1;
    }
    break;
  }

  const deviceCode = text(code?.device_code);
  const userCode = text(code?.user_code);
  const verificationUri = text(code?.verification_uri);
  if (!(deviceCode && userCode && verificationUri)) {
    io.err("sbox: the platform returned an incomplete device code response");
    return 1;
  }

  io.out(`To sign in, open ${printable(verificationUri)}`);
  io.out(`and enter the code ${printable(userCode, 40)}`);
  const complete = text(code?.verification_uri_complete);
  // SBOX_NO_BROWSER=1 turns off the default launcher (for CI, agents and the
  // test suite). An explicit openUrl still runs, so tests can observe it.
  const browserOff =
    !opts.openUrl && /^(1|true)$/i.test(process.env.SBOX_NO_BROWSER ?? "");
  if (complete && !opts.noBrowser && !browserOff) {
    const href = safeBrowserUrl(complete, base);
    if (href) {
      try {
        await (opts.openUrl ?? openInBrowser)(href);
      } catch {
        // Opening a browser is best effort.
      }
    } else {
      io.out(
        `Not opening a browser: the link is not an https link on ${printable(new URL(base).host)}. Open the URL above yourself.`
      );
    }
  }
  io.out("Waiting for approval…");

  let intervalSeconds = clamp(
    seconds(code?.interval, 5),
    MIN_INTERVAL_SECONDS,
    MAX_INTERVAL_SECONDS
  );
  let delayMs = intervalSeconds * 1000;
  const deadline = now() + seconds(code?.expires_in, 600) * 1000;
  // Every wait is cut to the time left, and below the timer's 2^31 ms limit.
  const sleep = (ms: number): Promise<void> =>
    rawSleep(clamp(Math.min(ms, deadline - now()), 0, MAX_TIMER_MS));
  let failures = 0;
  // A poll whose answer was lost may still have minted a key.
  let lostAnswer = false;
  for (;;) {
    await sleep(delayMs);
    if (now() >= deadline) {
      io.err("sbox: the code expired. Run `sbox login` again.");
      return 1;
    }
    let reply: { body: unknown; res: Response } | undefined;
    let failure = "";
    try {
      reply = await post("/api/device/token", {
        device_code: deviceCode,
        grant_type: DEVICE_GRANT_TYPE,
      });
      if (reply.res.status >= 500) {
        failure = `HTTP ${reply.res.status}`;
      }
    } catch (error) {
      failure = messageOf(error);
    }
    if (!reply || failure) {
      // A dropped connection, a timeout or a 5xx is retried a few times: the
      // platform settles a lost answer to the same approval without minting a
      // second key.
      lostAnswer = true;
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) {
        io.err(
          `sbox: lost the connection to ${printable(new URL(base).host)} (${failure})`
        );
        return 1;
      }
      delayMs = intervalSeconds * 1000;
      continue;
    }
    failures = 0;
    const { res } = reply;
    const body = reply.body as DeviceTokenResponse | undefined;

    if (res.status === 429) {
      delayMs = retryAfterMs(res, now()) ?? intervalSeconds * 1000;
      intervalSeconds = Math.min(intervalSeconds + 5, MAX_INTERVAL_SECONDS);
      continue;
    }

    const token = text(body?.access_token);
    if (res.ok && token) {
      const keyId = text(body?.key_id);
      if (!KEY_PATTERN.test(token)) {
        io.err(
          "sbox: the platform returned a key in an unexpected format; nothing was saved"
        );
        if (keyId) {
          io.err(
            `A key may have been created (key_id ${printable(keyId, 80)}); revoke it in the dashboard.`
          );
        }
        return 1;
      }
      let path: string;
      try {
        path = await writeStoredApiKey(token, opts);
      } catch (error) {
        io.err(`sbox: could not save the key (${messageOf(error)})`);
        io.err(
          keyId
            ? `A key was created (key_id ${printable(keyId, 80)}). Revoke it in the dashboard, then run \`sbox login\` again.`
            : "A key was created. Revoke it in the dashboard, then run `sbox login` again."
        );
        return 1;
      }
      const workspace = text(body?.workspace?.name);
      io.out(
        `✔ Signed in${workspace ? ` to ${printable(workspace, 80)}` : ""}. Key saved to ${path} (${maskKey(token)}).`
      );
      return 0;
    }

    const errorCode = text(body?.error);
    const rawDescription = text(body?.error_description);
    const description = rawDescription ? printable(rawDescription) : undefined;
    if (errorCode === "authorization_pending") {
      delayMs = intervalSeconds * 1000;
      continue;
    }
    if (errorCode === "slow_down") {
      // RFC 8628: back off by at least 5 s, or to the platform's interval.
      intervalSeconds = clamp(
        Math.max(intervalSeconds + 5, seconds(body?.interval, 0)),
        MIN_INTERVAL_SECONDS,
        MAX_INTERVAL_SECONDS
      );
      delayMs = intervalSeconds * 1000;
      continue;
    }
    if (errorCode === "expired_token") {
      io.err("sbox: the code expired. Run `sbox login` again.");
      return 1;
    }
    if (errorCode === "access_denied") {
      io.err(`sbox: ${description ?? "sign-in was denied"}`);
      return 1;
    }
    if (errorCode === "invalid_grant") {
      io.err(
        `sbox: ${description ?? "this sign-in request is no longer valid"}`
      );
      if (lostAnswer) {
        io.err(
          "An earlier answer was lost, so a key may have been created; check and revoke it in the dashboard."
        );
      }
      return 1;
    }
    io.err(
      `sbox: sign-in failed (${description ?? (errorCode ? printable(errorCode, 60) : `HTTP ${res.status}`)})`
    );
    return 1;
  }
}

/** Delete the saved key. It stays valid until revoked in the dashboard. */
export async function runLogout(
  opts: AuthCommandOptions = {}
): Promise<number> {
  const io = opts.io ?? DEFAULT_IO;
  let path: string;
  try {
    path = await removeStoredApiKey(opts);
  } catch (error) {
    io.err(`sbox: could not remove the saved key (${messageOf(error)})`);
    return 1;
  }
  io.out(`Signed out. Removed ${path}.`);
  io.out("The key stays valid until you revoke it on the dashboard.");
  return 0;
}

/** Report the key in use without a network call. */
export async function runWhoami(
  opts: AuthCommandOptions = {}
): Promise<number> {
  const io = opts.io ?? DEFAULT_IO;
  let resolved: Awaited<ReturnType<typeof resolveApiKey>>;
  try {
    resolved = await resolveApiKey(opts);
  } catch (error) {
    if (error instanceof CredentialsError) {
      io.err(`sbox: ${printable(error.message, 300)}`);
      return 1;
    }
    throw error;
  }
  if (!resolved.apiKey) {
    io.out("Not signed in. Run `sbox login` to save a key.");
    return 1;
  }
  if (resolved.source === "env") {
    io.out(`Signed in with SBOX_API_KEY (${maskKey(resolved.apiKey)}).`);
    return 0;
  }
  io.out(
    `Signed in with the saved key at ${credentialsPath(opts)} (${maskKey(resolved.apiKey)}).`
  );
  return 0;
}
