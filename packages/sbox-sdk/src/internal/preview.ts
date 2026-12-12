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
 * The path prefix every `ports.fetch` URL must stay under: the base URL's
 * pathname minus trailing slashes. Host-root previews get `""` — the whole
 * origin is the preview's space — while path-routed previews (e.g.
 * `https://gw.example.com/sb-abc123/`) get `/sb-abc123`.
 */
export function previewPathPrefix(base: URL): string {
  return base.pathname.replace(/\/+$/, "");
}

/** `pathname` is under `prefix` when it equals it or descends below it. */
function pathUnderPrefix(pathname: string, prefix: string): boolean {
  return (
    prefix === "" || pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/**
 * Resolve `path` against a preview/base URL and assert the result stays on
 * the same origin AND under the base URL's path prefix. `new URL(path, base)`
 * would drop the base pathname, so the caller path is joined under the
 * prefix manually and `new URL()` then normalizes `.`/`..` segments (incl.
 * percent-encoded ones). `path` undefined, `""` or `"/"` maps to the preview
 * root — the base pathname, not the host root. The assertion is a last
 * guard so preview credentials are provably never attached outside the
 * preview's own origin and path prefix.
 */
export function previewFetchUrl(
  path: string | undefined,
  baseUrl: string,
  provider?: string
): URL {
  assertPreviewFetchPath(path, provider);
  const base = new URL(baseUrl);
  const prefix = previewPathPrefix(base);
  const url =
    path === undefined || path === "" || path === "/"
      ? base
      : new URL(`${prefix}${path}`, base);
  if (url.origin !== base.origin || !pathUnderPrefix(url.pathname, prefix)) {
    throw new SandboxError(
      "Validation",
      "ports.fetch path must stay on the preview origin and path prefix",
      { provider }
    );
  }
  return url;
}

/** Upper bound on same-origin redirect hops followed for one ports.fetch. */
const MAX_PREVIEW_REDIRECT_HOPS = 5;

/**
 * Fetch a preview URL while keeping preview credentials inside the preview.
 *
 * `fetch` forwards custom headers across cross-origin redirects (only
 * Authorization, Cookie, Host and Proxy-Authorization are stripped), so
 * redirects are followed manually: each hop is issued with
 * `redirect: "manual"`, and a redirect target is only fetched when it stays
 * on the preview origin AND under the base's path prefix. Anything else — a
 * foreign origin, a path above the prefix, a missing Location, or more than
 * MAX_PREVIEW_REDIRECT_HOPS hops — returns the 3xx response to the caller
 * unfetched, so `credentials` (merged into the request headers, after the
 * caller's own) are provably never sent anywhere else.
 *
 * A caller-supplied `init.redirect` of "manual" or "error" is honoured as
 * is. Method semantics match fetch: 303 (and 301/302 for POST) downgrade to
 * GET and drop the body.
 */
export async function fetchPreview(
  url: URL | string,
  init: RequestInit | undefined,
  base: URL | string,
  credentials?: Record<string, string>,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (credentials) {
    for (const [k, v] of Object.entries(credentials)) {
      headers.set(k, v);
    }
  }
  const requestInit: RequestInit = { ...init, headers };
  if (init?.redirect === "manual" || init?.redirect === "error") {
    return fetchImpl(new URL(url).toString(), {
      ...requestInit,
      redirect: init.redirect,
    });
  }
  const baseUrl = new URL(base);
  const prefix = previewPathPrefix(baseUrl);
  const hopInit: RequestInit = { ...requestInit, redirect: "manual" };
  let current = new URL(url);
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(current.toString(), hopInit);
    if (res.status < 300 || res.status > 399) {
      return res;
    }
    const location = res.headers.get("location");
    if (!location || hop >= MAX_PREVIEW_REDIRECT_HOPS) {
      return res;
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return res;
    }
    if (
      next.origin !== baseUrl.origin ||
      !pathUnderPrefix(next.pathname, prefix)
    ) {
      return res;
    }
    // This hop is followed; release its body so the connection isn't held.
    await res.body?.cancel().catch(() => undefined);
    const method = (hopInit.method ?? "GET").toUpperCase();
    if (
      (res.status === 303 && method !== "HEAD") ||
      ((res.status === 301 || res.status === 302) && method === "POST")
    ) {
      const stripped = new Headers(hopInit.headers);
      for (const h of [
        "content-encoding",
        "content-language",
        "content-length",
        "content-location",
        "content-type",
      ]) {
        stripped.delete(h);
      }
      Object.assign(hopInit, {
        body: undefined,
        headers: stripped,
        method: "GET",
      });
    }
    current = next;
  }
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
