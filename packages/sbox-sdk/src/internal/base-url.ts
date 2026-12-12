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
  let h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  // A trailing DNS root dot (`localhost.`, `127.0.0.1.`) changes nothing.
  if (h.endsWith(".")) {
    h = h.slice(0, -1);
  }
  if (h === "localhost" || h.endsWith(".localhost")) {
    return true;
  }
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") {
    return true;
  }
  // IPv4-mapped IPv6 (`::ffff:a.b.c.d`): `new URL()` normalizes the dotted
  // quad to two hex groups (`[::ffff:127.0.0.1]` -> `[::ffff:7f00:1]`), so
  // both spellings get the IPv4 check. `::`/`0.0.0.0` never reach here.
  const mapped = /^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f:.]+)$/.exec(h);
  if (mapped) {
    const rest = mapped[1]!;
    if (rest.includes(":")) {
      const groups = rest.split(":");
      if (groups.length !== 2) {
        return false;
      }
      const hi = Number.parseInt(groups[0]!, 16);
      const lo = Number.parseInt(groups[1]!, 16);
      h = `${Math.floor(hi / 256)}.${hi % 256}.${Math.floor(lo / 256)}.${lo % 256}`;
    } else {
      h = rest;
    }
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
    `${option} must be an https:// URL; http:// is only allowed for loopback hosts or with allowInsecureBaseUrl: true in code (SBOX_ALLOW_INSECURE_BASE_URL=1 for the sbox CLI) (got '${parsed.protocol}//${parsed.host}')`,
    { provider: opts.provider }
  );
}

/** Read `process.env[name]` without assuming a Node-like global exists. */
export function envValue(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}
