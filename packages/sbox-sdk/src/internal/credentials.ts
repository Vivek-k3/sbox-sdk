/**
 * The key saved by `sbox login`.
 *
 * The file is a single API key under the platform config directory. It is
 * written with `0600` (the directory with `0700`) so another local user cannot
 * read it. Nothing here prints the key: callers use `maskKey` for the last
 * four characters.
 *
 * Resolution order is `SBOX_API_KEY` first, then this file. An explicit
 * `apiKey` passed to `cloud()` wins over both.
 */
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CredentialOptions {
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Defaults to the current user's home directory. */
  home?: string;
  /** Defaults to `process.platform`; injectable for tests. */
  platform?: NodeJS.Platform;
}

export interface ResolvedApiKey {
  apiKey?: string;
  source: "env" | "none" | "stored";
}

const CREDENTIALS_FILE = "credentials";

/** The `sbox` config directory: XDG on POSIX, `%APPDATA%` on Windows. */
export function credentialsDir(opts: CredentialOptions = {}): string {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    const appData =
      env.APPDATA || env.LOCALAPPDATA || join(home, "AppData", "Roaming");
    return join(appData, "sbox");
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(configHome, "sbox");
}

/** Absolute path of the credentials file. */
export function credentialsPath(opts: CredentialOptions = {}): string {
  return join(credentialsDir(opts), CREDENTIALS_FILE);
}

/** Last four characters only. Never format a key any other way. */
export function maskKey(key: string): string {
  const trimmed = key.trim();
  return trimmed.length <= 4 ? "…" : `…${trimmed.slice(-4)}`;
}

/** Read the saved key, or `undefined` when the file is missing or empty. */
export async function readStoredApiKey(
  opts: CredentialOptions = {}
): Promise<string | undefined> {
  try {
    const value = (await readFile(credentialsPath(opts), "utf-8")).trim();
    return value === "" ? undefined : value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Write the key atomically with `0600`, creating the directory with `0700`.
 * Returns the file path so the caller can tell the person where it went.
 */
export async function writeStoredApiKey(
  key: string,
  opts: CredentialOptions = {}
): Promise<string> {
  const path = credentialsPath(opts);
  const dir = dirname(path);
  await mkdir(dir, { mode: 0o700, recursive: true });
  await chmod(dir, 0o700).catch(() => undefined);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${key.trim()}\n`, { encoding: "utf-8", mode: 0o600 });
  await chmod(temp, 0o600).catch(() => undefined);
  await rename(temp, path);
  await chmod(path, 0o600).catch(() => undefined);
  return path;
}

/** Delete the saved key. Missing files are fine. Returns the file path. */
export async function removeStoredApiKey(
  opts: CredentialOptions = {}
): Promise<string> {
  const path = credentialsPath(opts);
  await rm(path, { force: true });
  return path;
}

/**
 * Resolve a key in the documented order: `SBOX_API_KEY`, then the file saved
 * by `sbox login`. An explicit `apiKey` passed to `cloud()` is handled there.
 */
export async function resolveApiKey(
  opts: CredentialOptions = {}
): Promise<ResolvedApiKey> {
  const env = opts.env ?? process.env;
  const fromEnv = env.SBOX_API_KEY?.trim();
  if (fromEnv) {
    return { apiKey: fromEnv, source: "env" };
  }
  const stored = await readStoredApiKey(opts);
  if (stored) {
    return { apiKey: stored, source: "stored" };
  }
  return { source: "none" };
}
