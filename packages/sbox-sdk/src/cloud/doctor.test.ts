import { describe, expect, it, vi } from "vitest";

import { formatDoctorReport, runCloudDoctor } from "./doctor.js";
import type { DoctorCheck, DoctorReport } from "./doctor.js";
import { PROTOCOL_VERSION, encode } from "./protocol.js";

const KEY = "sbox_live_SECRETVALUE1234";
const BASE = "https://api.sbox-sdk.dev";

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function session(routes?: string[]): Response {
  return new Response(
    encode({ capabilities: {}, flags: {}, protocol: PROTOCOL_VERSION, routes }),
    { status: 200 }
  );
}

/** A fetch that routes /healthz and /v1/session to the given handlers. */
function mockFetch(handlers: { health?: Handler; session?: Handler }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = vi.fn((input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ init, url });
    const handler = url.endsWith("/healthz")
      ? handlers.health
      : handlers.session;
    if (!handler) {
      throw new Error(`unexpected request to ${url}`);
    }
    return Promise.resolve(handler(url, init));
  });
  return { calls, fetch: impl as unknown as typeof fetch };
}

const DEFAULT_ENV = { SBOX_API_KEY: KEY };

const healthy: Handler = () => new Response("ok", { status: 200 });

function run(
  fetch: typeof globalThis.fetch,
  env: Record<string, string | undefined> = DEFAULT_ENV,
  extra: { nodeVersion?: string; allowInsecure?: boolean } = {}
): Promise<DoctorReport> {
  let t = 0;
  return runCloudDoctor({
    env,
    fetch,
    // Each reading advances 25 ms, so every measured latency is 25.
    now: () => (t += 25),
    allowInsecure: extra.allowInsecure,
    nodeVersion: extra.nodeVersion ?? "22.1.0",
    timeoutMs: 50,
  });
}

function check(report: DoctorReport, id: DoctorCheck["id"]): DoctorCheck {
  const found = report.checks.find((c) => c.id === id);
  if (!found) {
    throw new Error(`no ${id} check`);
  }
  return found;
}

describe("sbox doctor cloud", () => {
  it("passes when everything is configured", async () => {
    const { calls, fetch } = mockFetch({
      health: healthy,
      session: () => session(["main", "fallback"]),
    });
    const report = await run(fetch);

    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.id)).toEqual([
      "node",
      "apiKey",
      "gateway",
      "auth",
      "routes",
    ]);
    expect(report.checks.map((c) => c.status)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    expect(check(report, "apiKey")).toMatchObject({
      keyLast4: "1234",
      liveKey: true,
    });
    expect(check(report, "gateway").latencyMs).toBe(25);
    expect(check(report, "routes").routes).toEqual(["main", "fallback"]);

    const text = formatDoctorReport(report);
    expect(text).toContain("✔ SBOX_API_KEY is set, ends in 1234");
    expect(text).toContain("routes: main, fallback");
    expect(text).toContain("all checks passed");

    // Health first, without the key; then one session call. No sandbox calls.
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/healthz`,
      `${BASE}/v1/session`,
    ]);
    expect(JSON.stringify(calls[0]?.init.headers ?? {})).not.toContain(KEY);
    expect(calls.every((c) => !c.url.includes("/sandboxes"))).toBe(true);
  });

  it("fails on an old Node version", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => session(["a"]),
    });
    const report = await run(
      fetch,
      { SBOX_API_KEY: KEY },
      { nodeVersion: "18.19.0" }
    );
    expect(report.ok).toBe(false);
    expect(check(report, "node")).toMatchObject({ status: "fail" });
    expect(check(report, "node").message).toContain("requires >= 20.10");
  });

  it.each([
    ["20.9.0", "fail"],
    ["20.10.0", "ok"],
    ["22.1.0", "ok"],
  ])(
    "checks node %s against engines (>=20.10)",
    async (nodeVersion, status) => {
      const { fetch } = mockFetch({
        health: healthy,
        session: () => session(["a"]),
      });
      const report = await run(fetch, DEFAULT_ENV, { nodeVersion });
      expect(check(report, "node").status).toBe(status);
    }
  );

  it("fails when there is no API key, and skips the auth check", async () => {
    const { calls, fetch } = mockFetch({ health: healthy });
    const report = await run(fetch, {});
    expect(report.ok).toBe(false);
    expect(check(report, "apiKey").status).toBe("fail");
    expect(check(report, "apiKey").message).toContain("SBOX_API_KEY");
    expect(check(report, "gateway").status).toBe("ok");
    expect(check(report, "auth").status).toBe("skip");
    expect(check(report, "routes").status).toBe("skip");
    expect(calls).toHaveLength(1);
  });

  it("warns when the key is not a live key", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => session(["a"]),
    });
    const report = await run(fetch, { SBOX_API_KEY: "sbox_test_abcdef123456" });
    expect(report.ok).toBe(true);
    expect(check(report, "apiKey")).toMatchObject({
      keyLast4: "3456",
      liveKey: false,
      status: "warn",
    });
    expect(check(report, "apiKey").message).toContain(
      "does not start with sbox_live_"
    );
  });

  it("shows no characters of a very short key", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => session(["a"]),
    });
    const report = await run(fetch, { SBOX_API_KEY: "abc123" });
    expect(check(report, "apiKey").keyLast4).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain("abc123");
  });

  it("fails when the gateway is unreachable, and skips the auth check", async () => {
    const { calls, fetch } = mockFetch({
      health: () => {
        throw new TypeError("fetch failed");
      },
    });
    const report = await run(fetch);
    expect(report.ok).toBe(false);
    expect(check(report, "gateway").status).toBe("fail");
    expect(check(report, "gateway").message).toContain("unreachable");
    expect(check(report, "auth").message).toContain("gateway unreachable");
    expect(calls).toHaveLength(1);
  });

  it("fails when the gateway times out", async () => {
    const { fetch } = mockFetch({
      health: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          );
        }),
    });
    const report = await run(fetch);
    expect(check(report, "gateway").status).toBe("fail");
    expect(check(report, "gateway").message).toContain("timed out after 50 ms");
  });

  it("fails on a 5xx health response", async () => {
    const { fetch } = mockFetch({
      health: () => new Response("down", { status: 503 }),
    });
    const report = await run(fetch);
    expect(check(report, "gateway")).toMatchObject({
      httpStatus: 503,
      status: "fail",
    });
    expect(check(report, "auth").status).toBe("skip");
  });

  it("warns, then continues, when /healthz is missing", async () => {
    const { fetch } = mockFetch({
      health: () => new Response("nope", { status: 404 }),
      session: () => session(["a"]),
    });
    const report = await run(fetch);
    expect(report.ok).toBe(true);
    expect(check(report, "gateway").status).toBe("warn");
    expect(check(report, "auth").status).toBe("ok");
  });

  it("honours SBOX_BASE_URL", async () => {
    const { calls, fetch } = mockFetch({
      health: healthy,
      session: () => session(["a"]),
    });
    const report = await run(fetch, {
      SBOX_API_KEY: KEY,
      SBOX_BASE_URL: "https://gw.example.test/",
    });
    expect(report.baseUrl).toBe("https://gw.example.test");
    expect(calls.map((c) => c.url)).toEqual([
      "https://gw.example.test/healthz",
      "https://gw.example.test/v1/session",
    ]);
  });

  it.each([
    [401, "key invalid or revoked"],
    [403, "blocked before reaching the gateway"],
    [429, "rate limited"],
    [500, "gateway answered HTTP 500"],
  ])("maps HTTP %i on the session call to %s", async (status, message) => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () =>
        new Response("{}", { headers: { "retry-after": "7" }, status }),
    });
    const report = await run(fetch);
    expect(report.ok).toBe(false);
    expect(check(report, "auth")).toMatchObject({
      httpStatus: status,
      status: "fail",
    });
    expect(check(report, "auth").message).toContain(message);
    expect(check(report, "routes").status).toBe("skip");
    if (status === 429) {
      expect(check(report, "auth").message).toContain("retry after 7s");
    }
  });

  it("fails on a protocol mismatch", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () =>
        new Response(encode({ capabilities: {}, flags: {}, protocol: 99 })),
    });
    const report = await run(fetch);
    expect(check(report, "auth").status).toBe("fail");
    expect(check(report, "auth").message).toContain("protocol v99");
  });

  it("fails on an unparseable session body", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => new Response("<html>oops</html>", { status: 200 }),
    });
    const report = await run(fetch);
    expect(check(report, "auth").status).toBe("fail");
  });

  it("warns when no routes are configured", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => session([]),
    });
    const report = await run(fetch);
    expect(report.ok).toBe(true);
    expect(check(report, "routes").status).toBe("warn");
    expect(check(report, "routes").message).toContain(
      "add a provider key in the dashboard"
    );
  });

  it("warns when the gateway does not report routes", async () => {
    const { fetch } = mockFetch({ health: healthy, session: () => session() });
    const report = await run(fetch);
    expect(check(report, "routes").status).toBe("warn");
  });

  describe("error bodies from the gateway", () => {
    const wireError = (status: number, code: string, message: string) => () =>
      new Response(JSON.stringify({ error: { code, message } }), { status });

    it("shows the decoded, scrubbed message for other failures", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: wireError(500, "Provider", `upstream down for ${KEY}`),
      });
      const report = await run(fetch);
      const auth = check(report, "auth");
      expect(auth.status).toBe("fail");
      expect(auth.message).toContain(
        "gateway answered HTTP 500: upstream down"
      );
      expect(auth.message).toContain("[redacted]");
      expect(JSON.stringify(report)).not.toContain("SECRETVALUE");
    });

    it("treats 'no providers connected' as key accepted, with a routes warning", async () => {
      const link = "https://platform.sbox-sdk.dev/providers";
      const { fetch } = mockFetch({
        health: healthy,
        session: wireError(
          400,
          "Validation",
          `no providers connected: add a provider key at ${link}`
        ),
      });
      const report = await run(fetch);
      expect(report.ok).toBe(true);
      expect(check(report, "auth")).toMatchObject({
        httpStatus: 400,
        status: "ok",
      });
      expect(check(report, "auth").message).toContain("key accepted");
      expect(check(report, "routes")).toMatchObject({ status: "warn" });
      expect(check(report, "routes").message).toBe(
        `no provider connected: add one at ${link}`
      );
    });

    it("treats a project with no enabled providers the same way", async () => {
      const link =
        "https://platform.sbox-sdk.dev/~/projects/p1/settings/routing";
      const { fetch } = mockFetch({
        health: healthy,
        session: wireError(
          400,
          "Validation",
          `project 'Web' has no enabled providers: pick some at ${link}`
        ),
      });
      const report = await run(fetch);
      expect(report.ok).toBe(true);
      expect(check(report, "auth").status).toBe("ok");
      expect(check(report, "routes").message).toContain(link);
    });

    it("keeps other 400s as failures with their message", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: wireError(400, "Validation", "bad sbox-requires header"),
      });
      const report = await run(fetch);
      expect(check(report, "auth").status).toBe("fail");
      expect(check(report, "auth").message).toContain(
        "gateway answered HTTP 400: bad sbox-requires header"
      );
    });

    it("falls back to the status when the body is not a protocol error", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: () =>
          new Response("<html>bad gateway</html>", { status: 502 }),
      });
      const report = await run(fetch);
      expect(check(report, "auth").message).toContain(
        "gateway answered HTTP 502 ("
      );
    });

    it("words a 403 as a proxy or firewall block, not an access problem", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: () => new Response("Forbidden", { status: 403 }),
      });
      const report = await run(fetch);
      const message = check(report, "auth").message;
      expect(message).toContain("blocked before reaching the gateway");
      expect(message).toContain("proxy or firewall");
      expect(message).not.toMatch(/workspace|project/);
    });
  });

  describe("insecure base URLs", () => {
    it("warns on http to a remote host and skips the authenticated call", async () => {
      const { calls, fetch } = mockFetch({
        health: healthy,
        session: () => session(["a"]),
      });
      const report = await run(fetch, {
        SBOX_API_KEY: KEY,
        SBOX_BASE_URL: "http://gw.example.test",
      });
      expect(check(report, "gateway").status).toBe("warn");
      expect(check(report, "gateway").message).toContain(
        "your API key would be sent unencrypted"
      );
      expect(check(report, "auth").status).toBe("skip");
      expect(check(report, "auth").message).toContain("--allow-insecure");
      expect(check(report, "routes").status).toBe("skip");
      expect(report.ok).toBe(true);
      expect(calls.map((c) => c.url)).toEqual([
        "http://gw.example.test/healthz",
      ]);
    });

    it("sends the key over http only with allowInsecure", async () => {
      const { calls, fetch } = mockFetch({
        health: healthy,
        session: () => session(["a"]),
      });
      const report = await run(
        fetch,
        { SBOX_API_KEY: KEY, SBOX_BASE_URL: "http://gw.example.test" },
        { allowInsecure: true }
      );
      expect(check(report, "gateway").status).toBe("warn");
      expect(check(report, "auth").status).toBe("ok");
      expect(calls).toHaveLength(2);
    });

    it.each([
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://127.1.2.3",
      "http://[::1]:8787",
      "http://dev.localhost",
    ])("does not warn for loopback %s", async (base) => {
      const { calls, fetch } = mockFetch({
        health: healthy,
        session: () => session(["a"]),
      });
      const report = await run(fetch, {
        SBOX_API_KEY: KEY,
        SBOX_BASE_URL: base,
      });
      expect(check(report, "gateway").status).toBe("ok");
      expect(check(report, "auth").status).toBe("ok");
      expect(calls).toHaveLength(2);
    });

    it("strips userinfo from the printed base URL and never sends it", async () => {
      const { calls, fetch } = mockFetch({
        health: healthy,
        session: () => session(["a"]),
      });
      const report = await run(fetch, {
        SBOX_API_KEY: KEY,
        SBOX_BASE_URL: "https://alice:hunter2@gw.example.test/",
      });
      const output = [formatDoctorReport(report), JSON.stringify(report)].join(
        "\n"
      );
      expect(report.baseUrl).toBe("https://gw.example.test");
      expect(output).not.toContain("hunter2");
      expect(output).not.toContain("alice");
      expect(calls.every((c) => !c.url.includes("hunter2"))).toBe(true);
      expect(check(report, "gateway").status).toBe("warn");
      expect(check(report, "gateway").message).toContain("are ignored");
    });

    it("does not echo userinfo from an unparseable base URL", async () => {
      const { fetch } = mockFetch({ health: healthy });
      const report = await run(fetch, {
        SBOX_API_KEY: KEY,
        SBOX_BASE_URL: "://alice:hunter2@",
      });
      expect(check(report, "gateway").status).toBe("fail");
      expect(JSON.stringify(report)).not.toContain("hunter2");
    });
  });

  describe("session body problems", () => {
    it("reports a stalled body as timed out, not invalid", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: (_url, init) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              init.signal?.addEventListener("abort", () =>
                controller.error(init.signal?.reason)
              );
            },
          });
          return new Response(body, { status: 200 });
        },
      });
      const report = await run(fetch);
      expect(check(report, "auth").status).toBe("fail");
      expect(check(report, "auth").message).toContain(
        "session response timed out after 50 ms"
      );
      expect(check(report, "auth").message).not.toContain("not valid");
    });

    it("says 'not a sbox gateway' when the session has no protocol", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: () => new Response(JSON.stringify({ hello: "world" })),
      });
      const report = await run(fetch);
      expect(check(report, "auth").status).toBe("fail");
      expect(check(report, "auth").message).toContain("not a sbox gateway");
    });

    it("fails cleanly on a JSON body that is not an object", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: () => new Response("null"),
      });
      const report = await run(fetch);
      expect(check(report, "auth").status).toBe("fail");
      expect(check(report, "auth").message).toContain("not valid");
    });
  });

  describe("transport error causes", () => {
    const withCause = (code: string) => () => {
      throw new TypeError("fetch failed", { cause: { code } });
    };

    it.each(["ECONNREFUSED", "ENOTFOUND"])(
      "appends %s to the offline message",
      async (code) => {
        const { fetch } = mockFetch({ health: withCause(code) });
        const report = await run(fetch);
        expect(check(report, "gateway").message).toContain(
          `is unreachable: fetch failed (${code})`
        );
      }
    );

    it("appends the cause to a failed session request too", async () => {
      const { fetch } = mockFetch({
        health: healthy,
        session: withCause("ECONNRESET"),
      });
      const report = await run(fetch);
      expect(check(report, "auth").message).toContain(
        "session request failed: fetch failed (ECONNRESET)"
      );
    });
  });

  describe("secrecy", () => {
    const failures: [string, Handler | undefined, Handler | undefined][] = [
      ["success", healthy, () => session(["a"])],
      ["401", healthy, () => new Response("{}", { status: 401 })],
      [
        "error body that echoes the key",
        healthy,
        () => new Response(`bad key ${KEY}`, { status: 401 }),
      ],
      [
        "transport error that echoes the key",
        healthy,
        () => {
          throw new Error(`connect failed for Bearer ${KEY}`);
        },
      ],
      ["route names that echo the key", healthy, () => session([`r-${KEY}`])],
      [
        "Retry-After that echoes the key",
        healthy,
        () =>
          new Response("{}", { headers: { "retry-after": KEY }, status: 429 }),
      ],
    ];

    it.each(failures)(
      "never prints the key (%s)",
      async (_name, health, sess) => {
        const { fetch } = mockFetch({ health, session: sess });
        const report = await run(fetch);
        const output = [
          formatDoctorReport(report),
          JSON.stringify(report),
        ].join("\n");
        expect(output).not.toContain(KEY);
        expect(output).not.toContain("SECRETVALUE");
      }
    );
  });

  it("serialises to JSON for agents", async () => {
    const { fetch } = mockFetch({
      health: healthy,
      session: () => session(["a"]),
    });
    const report = await run(fetch);
    const json = JSON.stringify(report);
    const parsed = JSON.parse(json) as DoctorReport;
    expect(parsed).toMatchObject({
      baseUrl: BASE,
      ok: true,
    });
    expect(parsed.checks[1]).toMatchObject({
      id: "apiKey",
      keyLast4: "1234",
      liveKey: true,
      status: "ok",
    });
  });
});
