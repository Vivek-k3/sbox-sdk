/**
 * The key saved by `sbox login`.
 *
 * The file is a single API key under the platform config directory. It is
 * written with `0600` (the directory with `0700`) so another local user cannot
 * read it. On POSIX the directory must be a real directory owned by the current
 * user; a symlink, another owner, or group/other bits that cannot be cleared
 * make the write fail. On Windows there are no mode bits: the file relies on
 * the ACL that `%APPDATA%` already carries (readable by the signed-in user,
 * SYSTEM and administrators), and nothing here changes it. Nothing prints the
 * key: callers use `maskKey` for the last four characters.
 *
 * Resolution order is `SBOX_API_KEY` first, then this file. An explicit
 * `apiKey` passed to `cloud()` wins over both.
 */
import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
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

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Group and other permission bits (the low six bits of a mode). */
function looseBits(mode: number): number {
  return mode % 0o100;
}

/**
 * The saved key cannot be used. `unreadable` is a filesystem error such as
 * EACCES; `corrupt` is a file that is not a single token. Messages never
 * include the file's contents.
 */
export class CredentialsError extends Error {
  readonly kind: "corrupt" | "unreadable";
  readonly path: string;

  constructor(kind: "corrupt" | "unreadable", message: string, path: string) {
    super(message);
    this.name = "CredentialsError";
    this.kind = kind;
    this.path = path;
  }
}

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

/**
 * Read the saved key, or `undefined` when the file is missing or empty. A file
 * that cannot be read (EACCES, a directory, ...) or that holds more than one
 * token throws `CredentialsError`, so callers can say so instead of reporting
 * a missing key.
 */
export async function readStoredApiKey(
  opts: CredentialOptions = {}
): Promise<string | undefined> {
  const path = credentialsPath(opts);
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return undefined;
    }
    throw new CredentialsError(
      "unreadable",
      `cannot read the saved key at ${path} (${code ?? "unknown error"}); fix its permissions or run \`sbox logout\``,
      path
    );
  }
  const value = raw.trim();
  if (value === "") {
    return undefined;
  }
  if (/\s/.test(value) || hasControlCharacter(value)) {
    throw new CredentialsError(
      "corrupt",
      `the saved key at ${path} is corrupt; run \`sbox login\` again`,
      path
    );
  }
  return value;
}

/**
 * Make sure `dir` is a real directory we own with no group/other access.
 * POSIX only; Windows has no mode bits to check.
 */
async function secureDirectory(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (info.isSymbolicLink()) {
    throw new Error(`refusing to save a key: ${dir} is a symlink`);
  }
  if (!info.isDirectory()) {
    throw new Error(`refusing to save a key: ${dir} is not a directory`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) {
    throw new Error(
      `refusing to save a key: ${dir} is not owned by the current user`
    );
  }
  if (looseBits(info.mode) === 0) {
    return;
  }
  const loose = `refusing to save a key: ${dir} is accessible to other users and its permissions could not be tightened`;
  try {
    await chmod(dir, 0o700);
  } catch {
    throw new Error(loose);
  }
  if (looseBits((await lstat(dir)).mode) !== 0) {
    throw new Error(loose);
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
  if ((opts.platform ?? process.platform) !== "win32") {
    await secureDirectory(dir);
  }
  // `wx` never follows or reuses an existing file, and the mode is set at
  // creation, so the key is never readable by anyone else, even briefly.
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  let renamed = false;
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(`${key.trim()}\n`, "utf-8");
    } finally {
      await handle.close();
    }
    await rename(temp, path);
    renamed = true;
  } finally {
    if (!renamed) {
      await rm(temp, { force: true }).catch(() => undefined);
    }
  }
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
