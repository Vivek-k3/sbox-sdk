/**
 * `sbox login`, `sbox logout` and `sbox whoami`.
 *
 * `login` is OAuth device authorization (RFC 8628) against the platform
 * dashboard. It prints a short code, opens the approval page and polls until
 * the platform hands back a new `sbox_live_` key. The key is written with
 * `writeStoredApiKey`; it is never printed.
 */
import { spawn } from "node:child_process";
import { hostname as osHostname } from "node:os";

import type { CredentialOptions } from "./internal/credentials.js";
import {
  credentialsPath,
  maskKey,
  removeStoredApiKey,
  resolveApiKey,
  writeStoredApiKey,
} from "./internal/credentials.js";

export const DEFAULT_PLATFORM_URL = "https://platform.sbox-sdk.dev";
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const MAX_POLL_FAILURES = 3;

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
  workspace?: { name?: unknown };
}

function seconds(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Platform origin from `--platform-url`, `SBOX_PLATFORM_URL`, or the default. */
export function platformUrl(
  flag: string | undefined,
  env: Record<string, string | undefined> = process.env
): string {
  const raw = flag || env.SBOX_PLATFORM_URL || DEFAULT_PLATFORM_URL;
  return raw.replace(/\/+$/, "");
}

/** `<hostname> sbox CLI`, capped at the platform's 40 character label. */
export function deviceLabel(hostname: string): string {
  const label = `${hostname} sbox CLI`.replace(/\s+/g, " ").trim();
  return label.slice(0, 40);
}

/**
 * Open a URL with the platform's browser launcher. A missing launcher is not
 * an error: the code and URL are already on screen.
 */
export function openInBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform
): void {
  let command: string;
  let args: string[];
  if (platform === "darwin") {
    command = "open";
    args = [url];
  } else if (platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", url];
  } else {
    command = "xdg-open";
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The URL is printed either way.
  }
}

/** Parse the flags shared by the auth commands. Throws on an unknown flag. */
export function parseAuthFlags(args: string[]): AuthFlags {
  const flags: AuthFlags = { help: false, noBrowser: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--no-browser") {
      flags.noBrowser = true;
    } else if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--platform-url") {
      const value = args[++i];
      if (!value) {
        throw new Error("--platform-url needs a value");
      }
      flags.platformUrl = value;
    } else if (arg.startsWith("--platform-url=")) {
      flags.platformUrl = arg.slice("--platform-url=".length);
    } else if (arg === "--label") {
      const value = args[++i];
      if (!value) {
        throw new Error("--label needs a value");
      }
      flags.label = value;
    } else if (arg.startsWith("--label=")) {
      flags.label = arg.slice("--label=".length);
    } else {
      throw new Error(`unknown option '${arg}'`);
    }
  }
  return flags;
}

async function readJson<T>(res: Response): Promise<T | undefined> {
  try {
    const body: unknown = await res.json();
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
  const sleep =
    opts.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const env = opts.env ?? process.env;
  const base = platformUrl(opts.platformUrl, env);

  if (typeof fetchImpl !== "function") {
    io.err("sbox: this runtime has no fetch; use Node 20 or later");
    return 1;
  }

  let label = opts.label;
  if (!label) {
    try {
      label = deviceLabel((opts.hostname ?? osHostname)());
    } catch {
      label = "sbox CLI";
    }
  }

  let code: DeviceCodeResponse | undefined;
  try {
    const res = await fetchImpl(`${base}/api/device/code`, {
      body: JSON.stringify({ client_name: label }),
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      method: "POST",
    });
    code = await readJson<DeviceCodeResponse>(res);
    if (!res.ok) {
      io.err(
        `sbox: could not start sign-in (${text(code?.error_description) ?? `HTTP ${res.status}`})`
      );
      return 1;
    }
  } catch (error) {
    io.err(`sbox: could not reach ${base} (${messageOf(error)})`);
    return 1;
  }

  const deviceCode = text(code?.device_code);
  const userCode = text(code?.user_code);
  const verificationUri = text(code?.verification_uri);
  if (!(deviceCode && userCode && verificationUri)) {
    io.err("sbox: the platform returned an incomplete device code response");
    return 1;
  }

  io.out(`To sign in, open ${verificationUri}`);
  io.out(`and enter the code ${userCode}`);
  const complete = text(code?.verification_uri_complete);
  if (complete && !opts.noBrowser) {
    try {
      await (opts.openUrl ?? openInBrowser)(complete);
    } catch {
      // Opening a browser is best effort.
    }
  }
  io.out("Waiting for approval…");

  let intervalSeconds = seconds(code?.interval, 5);
  let delayMs = intervalSeconds * 1000;
  const deadline = now() + seconds(code?.expires_in, 600) * 1000;
  let failures = 0;
  for (;;) {
    await sleep(delayMs);
    if (now() >= deadline) {
      io.err("sbox: the code expired. Run `sbox login` again.");
      return 1;
    }
    let res: Response;
    try {
      res = await fetchImpl(`${base}/api/device/token`, {
        body: JSON.stringify({
          device_code: deviceCode,
          grant_type: DEVICE_GRANT_TYPE,
        }),
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        method: "POST",
      });
    } catch (error) {
      // A dropped connection is retried a few times: the platform settles a
      // lost answer to the same approval without minting a second key.
      failures += 1;
      if (failures >= MAX_POLL_FAILURES) {
        io.err(`sbox: lost the connection to ${base} (${messageOf(error)})`);
        return 1;
      }
      delayMs = intervalSeconds * 1000;
      continue;
    }
    failures = 0;

    if (res.status === 429) {
      delayMs = retryAfterMs(res, now()) ?? intervalSeconds * 1000;
      intervalSeconds += 5;
      continue;
    }

    const body = await readJson<DeviceTokenResponse>(res);
    const token = text(body?.access_token);
    if (res.ok && token) {
      let path: string;
      try {
        path = await writeStoredApiKey(token, opts);
      } catch (error) {
        io.err(`sbox: could not save the key (${messageOf(error)})`);
        return 1;
      }
      const workspace = text(body?.workspace?.name);
      io.out(
        `✔ Signed in${workspace ? ` to ${workspace}` : ""}. Key saved to ${path} (${maskKey(token)}).`
      );
      return 0;
    }

    const errorCode = text(body?.error);
    const description = text(body?.error_description);
    if (errorCode === "authorization_pending") {
      delayMs = intervalSeconds * 1000;
      continue;
    }
    if (errorCode === "slow_down") {
      // RFC 8628: back off by at least 5 s, or to the platform's interval.
      intervalSeconds = Math.max(
        intervalSeconds + 5,
        seconds(body?.interval, 0)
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
      return 1;
    }
    io.err(
      `sbox: sign-in failed (${description ?? errorCode ?? `HTTP ${res.status}`})`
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
  const resolved = await resolveApiKey(opts);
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
