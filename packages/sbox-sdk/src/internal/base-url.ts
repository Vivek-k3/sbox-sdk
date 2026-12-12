/**
 * Shared validation for endpoints that will carry credentials. Adapters that
 * accept a base URL / endpoint option must run it through
 * `assertSecureBaseUrl` so an env-set or programmatic override cannot point a
 * provider key at a cleartext `http://` host.
 */
import { SandboxError } from "./errors.js";

/**
 * Option field every credential-bearing adapter exposes as the opt-out for
 * `assertSecureBaseUrl`. It is deliberately code-only: there is no env var for
 * it, so an injected environment cannot turn the check off.
 */
export interface InsecureBaseUrlOption {
  /**
   * Allow a cleartext `http://` base URL outside loopback (e.g. a local
   * sidecar or test fixture). `http://` to a loopback host is always allowed
   * without this. Credentials still travel unencrypted, so prefer `https://`.
   */
  allowInsecureBaseUrl?: boolean;
}

/** True when `hostname` (from a parsed URL) is loopback-only. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) {
    return true;
  }
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return (
    m !== null &&
    Number(m[1]) === 127 &&
    Number(m[2]) <= 255 &&
    Number(m[3]) <= 255 &&
    Number(m[4]) <= 255
  );
}

/**
 * Throw a `Validation` SandboxError unless `url` is `undefined`, `https:`, or
 * `http:` to a loopback host. A non-loopback `http:` URL passes only when
 * `opts.allow` (i.e. `allowInsecureBaseUrl: true` in code) is set. Embedded
 * userinfo (`http://user:pass@host`) is always rejected.
 */
export function assertSecureBaseUrl(
  url: string | undefined,
  opts: { allow?: boolean; option?: string; provider?: string } = {}
): void {
  if (url === undefined || url === "") {
    return;
  }
  const option = opts.option ?? "baseUrl";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SandboxError(
      "Validation",
      `${option} is not a valid URL: '${url}'`,
      { provider: opts.provider }
    );
  }
  if (parsed.username || parsed.password) {
    throw new SandboxError(
      "Validation",
      `${option} must not embed credentials in the URL`,
      { provider: opts.provider }
    );
  }
  if (parsed.protocol === "https:") {
    return;
  }
  if (
    parsed.protocol === "http:" &&
    (isLoopbackHost(parsed.hostname) || opts.allow === true)
  ) {
    return;
  }
  throw new SandboxError(
    "Validation",
    `${option} must be an https:// URL; http:// is only allowed for loopback hosts or with allowInsecureBaseUrl (got '${parsed.protocol}//${parsed.host}')`,
    { provider: opts.provider }
  );
}

/** Read `process.env[name]` without assuming a Node-like global exists. */
export function envValue(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}
