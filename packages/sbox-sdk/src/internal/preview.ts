/**
 * Preview normalization + browser helpers. Adapters return a plain `Preview`;
 * the core fills `wsUrl`/`auth` so every provider looks the same, and
 * `browserUrl()` turns a preview into something a browser (incl. a WebSocket)
 * can open directly.
 */
import { NotSupportedError, SandboxError } from "./errors.js";
import type { Preview, PreviewAuth } from "./types.js";

/** Fill `wsUrl` and `auth` defaults on an adapter-returned preview. */
export function normalizePreview(p: Preview): Preview {
  const auth: PreviewAuth =
    p.auth ??
    (p.token
      ? { headers: { Authorization: `Bearer ${p.token}` }, type: "header" }
      : { type: "public" });
  let wsUrl = p.wsUrl;
  if (!wsUrl) {
    try {
      const u = new URL(p.url);
      if (u.protocol === "https:" || u.protocol === "http:") {
        u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
        wsUrl = u.toString();
      }
    } catch {
      // not a URL; leave wsUrl unset
    }
  }
  return { ...p, auth, ...(wsUrl ? { wsUrl } : {}) };
}

/**
 * A caller-supplied `ports.fetch` path must be a `'/...'` path. `//host`
 * (scheme-relative), a scheme (`https://...`), a backslash (URL parsers treat
 * `\` as `/` on special schemes) and control characters are all rejected —
 * anything else could make the request leave the preview's origin with
 * preview credentials attached.
 */
export function assertPreviewFetchPath(
  path: string | undefined,
  provider?: string
): void {
  const unsafeChar = (p: string): boolean => {
    for (const ch of p) {
      const cp = ch.codePointAt(0) ?? 0;
      // backslash, C0/C1 controls and DEL are all meaningful to URL parsers
      if (cp === 0x5c || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
        return true;
      }
    }
    return false;
  };
  if (
    path !== undefined &&
    path !== "" &&
    (!path.startsWith("/") || path.startsWith("//") || unsafeChar(path))
  ) {
    throw new SandboxError(
      "Validation",
      "ports.fetch path must start with a single '/' and must not contain backslashes or control characters",
      { provider }
    );
  }
}

/**
 * Resolve `path` against a preview/base URL and assert the result stays on
 * the same origin. `new URL()` normalizes `.`/`..` segments, and a validated
 * `'/...'` path can never change the origin — the assertion is a last guard
 * so preview credentials are provably never attached to a foreign origin.
 */
export function previewFetchUrl(
  path: string | undefined,
  baseUrl: string,
  provider?: string
): URL {
  assertPreviewFetchPath(path, provider);
  const base = new URL(baseUrl);
  const url = new URL(path ?? "/", base);
  if (url.origin !== base.origin) {
    throw new SandboxError(
      "Validation",
      "ports.fetch path must stay on the preview origin",
      { provider }
    );
  }
  return url;
}

export interface BrowserUrlOptions {
  /** "ws" returns the WebSocket URL. Default "http". */
  protocol?: "http" | "ws";
  /** Path (and query) to append, e.g. "/websockify". */
  path?: string;
}

/**
 * A URL a browser can open with no custom headers: query-token and signed-URL
 * previews get their auth baked in. Throws `NotSupportedError` for
 * header-only auth (a browser WebSocket cannot send headers).
 */
export function browserUrl(
  preview: Preview,
  opts: BrowserUrlOptions = {}
): string {
  const p = normalizePreview(preview);
  const base = opts.protocol === "ws" ? (p.wsUrl ?? p.url) : p.url;
  const u = new URL(base);
  if (opts.path) {
    const extra = new URL(opts.path, "http://x");
    u.pathname = `${u.pathname.replace(/\/$/, "")}${extra.pathname}`;
    for (const [k, v] of extra.searchParams) {
      u.searchParams.set(k, v);
    }
  }
  const auth = p.auth!;
  if (auth.type === "header") {
    throw new NotSupportedError(
      "preview",
      "browserUrl (this preview needs auth headers; browsers cannot send them on a WebSocket)"
    );
  }
  if (auth.type === "query") {
    u.searchParams.set(auth.param, auth.token);
  }
  return u.toString();
}
