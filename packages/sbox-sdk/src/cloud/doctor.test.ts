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
  extra: { nodeVersion?: string } = {}
): Promise<DoctorReport> {
  let t = 0;
  return runCloudDoctor({
    env,
    fetch,
    // Each reading advances 25 ms, so every measured latency is 25.
    now: () => (t += 25),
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
    expect(check(report, "node").message).toContain("requires >= 20");
  });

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
    [403, "key lacks access"],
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
