/**
 * `cloud()` against an in-process `createGatewayHandler()` routing to memory
 * providers. The fetch shim hands requests straight to the handler, so this
 * exercises the full wire protocol (JSON, NDJSON streams, raw file bodies)
 * without a network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../internal/client.js";
import {
  SandboxError,
  isBudgetError,
  parseRetryAfter,
} from "../internal/errors.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  SandboxProvider,
} from "../internal/types.js";
import { memory } from "../memory/index.js";
import { memoryStatsStore, router } from "../router/index.js";
import { cloud, fromWireError } from "./index.js";
import { createGatewayHandler } from "./server.js";
import type { GatewayEvent, GatewayHandlerOptions } from "./server.js";

const KEY = "sbox_test_key";
const BASE = "https://gateway.test/api";

const CTX: CallContext = { attempt: 1, fetch };

/** A gateway serving a single route backed by `provider`. */
function single(
  provider: SandboxProvider,
  extra: Partial<GatewayHandlerOptions> = {}
) {
  return gateway({
    resolve: (_req, { requires }) =>
      router({ candidates: [{ name: "a", provider }], requires }),
    ...extra,
  });
}

/** memory(), with every created/connected handle passed through `patch`. */
function patched(
  patch: (h: DriverHandle) => DriverHandle,
  base: SandboxProvider = memory({ idPrefix: "p" })
): SandboxProvider {
  return {
    ...base,
    async connect(id, ctx) {
      return patch(await base.connect(id, ctx));
    },
    async create(spec, ctx) {
      return patch(await base.create(spec, ctx));
    },
  };
}

function gateway(extra: Partial<GatewayHandlerOptions> = {}) {
  const events: GatewayEvent[] = [];
  // Providers persist across requests, like a real account's sandboxes do.
  const a = memory({ idPrefix: "a" });
  const b = memory({ idPrefix: "b" });
  const handler = createGatewayHandler({
    basePath: "/api",
    onEvent: (e) => {
      events.push(e);
    },
    resolve: (req, { requires }) => {
      if (req.headers.get("authorization") !== `Bearer ${KEY}`) {
        throw new SandboxError("Unauthorized", "bad api key");
      }
      return router({
        candidates: [
          { name: "a", provider: a },
          { name: "b", provider: b },
        ],
        requires,
      });
    },
    ...extra,
  });
  const fetchShim: typeof fetch = (input, init) =>
    handler(new Request(input as string, init));
  return { events, fetch: fetchShim, handler };
}

describe("cloud: conformance", () => {
  it("passes the shared suite through the gateway protocol", async () => {
    const gw = gateway();
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const report = await runConformance(provider, { live: true });
    const failed = report.checks.filter((c) => !c.ok);
    expect(JSON.stringify(failed, null, 2)).toBe("[]");
  });
});

describe("cloud: session", () => {
  it("rejects a bad API key with Unauthorized", async () => {
    const gw = gateway();
    await expect(
      cloud({ apiKey: "nope", baseUrl: BASE, fetch: gw.fetch })
    ).rejects.toMatchObject({ code: "Unauthorized" });
  });

  it("requires a key and defaults to the hosted gateway", async () => {
    await expect(cloud({ baseUrl: BASE })).rejects.toMatchObject({
      code: "Unauthorized",
    });
    const urls: string[] = [];
    await cloud({
      apiKey: KEY,
      fetch: (input) => {
        urls.push(String(input));
        return Promise.reject(new Error("offline"));
      },
    }).catch(() => undefined);
    expect(urls[0]).toBe("https://api.sbox-sdk.dev/v1/session");
  });

  it("never reports native stdin: the wire carries none", async () => {
    const backend = memory();
    const gw = single({
      ...backend,
      flags: { ...backend.flags, stdinNative: true },
    });
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    expect(p.flags.stdinNative).toBe(false);
    const sb = await createSandboxClient({ provider: p }).create();
    expect((await sb.commands.run("cat", { stdin: "over wire" })).stdout).toBe(
      "over wire"
    );
    await sb.destroy();
  });

  it("forwards `requires` so the gateway routes on it", async () => {
    const gw = gateway();
    await expect(
      cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch, requires: ["gpu"] })
    ).rejects.toMatchObject({ code: "Validation" });
  });

  it("sends `customerId` as a header on every request", async () => {
    const seen: (string | null)[] = [];
    const gw = gateway();
    const p = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      customerId: " cust_42 ",
      fetch: (input, init) => {
        seen.push(new Headers(init?.headers).get("sbox-customer"));
        return gw.fetch(input, init);
      },
    });
    const sb = await createSandboxClient({ provider: p }).create();
    await sb.destroy();
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.every((v) => v === "cust_42")).toBe(true);
  });

  it("hands the gateway the customer on resolve and create events", async () => {
    const seen: (string | undefined)[] = [];
    const gw = gateway({
      resolve: (_req, { customerId, requires }) => {
        seen.push(customerId);
        return router({
          candidates: [{ name: "a", provider: memory({ idPrefix: "a" }) }],
          requires,
        });
      },
    });
    const tagged = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      customerId: "cust_42",
      fetch: gw.fetch,
    });
    await createSandboxClient({ provider: tagged }).create();
    const plain = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    await createSandboxClient({ provider: plain }).create();
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(["cust_42", "cust_42", undefined, undefined]);
    const creates = gw.events.filter((e) => e.type === "sandbox.create");
    expect(creates.map((e) => "customerId" in e && e.customerId)).toEqual([
      "cust_42",
      undefined,
    ]);
  });

  it("the gateway rejects a malformed sbox-customer header", async () => {
    const gw = gateway();
    const res = await gw.fetch(`${BASE}/v1/session`, {
      body: "{}",
      headers: {
        authorization: `Bearer ${KEY}`,
        "sbox-customer": "x".repeat(200),
      },
      method: "POST",
    });
    expect(res.status).toBe(400);
  });

  it("rejects a `customerId` that can't travel as a header", async () => {
    for (const customerId of ["", "a\nb", "x".repeat(129), "café"]) {
      await expect(
        cloud({ apiKey: KEY, baseUrl: BASE, customerId })
      ).rejects.toMatchObject({ code: "Validation" });
    }
  });

  it("reports capabilities the wire can't carry as unsupported", async () => {
    const gw = gateway();
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    expect(p.capabilities.pty).toBe("unsupported");
    expect(p.capabilities.templateBuild).toBe("unsupported");
    expect(p.capabilities.snapshot).toBe("native");
    expect(p.routes).toEqual(["a", "b"]);
  });
});

describe("cloud: usage events", () => {
  it("emits create, exec, file and destroy events for analytics", async () => {
    const gw = gateway();
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    const sb = await client.create();
    const res = await sb.commands.run("echo hi");
    expect(res.stdout.trim()).toBe("hi");
    await sb.files.write("/tmp/f.txt", "abc");
    expect(await (await sb.files.read("/tmp/f.txt")).text()).toBe("abc");
    await sb.destroy();
    // Events are fire-and-forget; let them flush.
    await new Promise((r) => setTimeout(r, 0));
    const types = gw.events.map((e) => e.type);
    expect(types).toContain("sandbox.create");
    expect(types).toContain("exec");
    expect(types).toContain("files.write");
    expect(types).toContain("files.read");
    expect(types.at(-1)).toBe("sandbox.destroy");
    const exec = gw.events.find((e) => e.type === "exec");
    expect(exec).toMatchObject({ exitCode: 0, ok: true });
  });

  it("a throwing onEvent never breaks a request", async () => {
    const gw = gateway({
      onEvent: () => {
        throw new Error("analytics down");
      },
    });
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    const sb = await client.create();
    expect((await sb.commands.run("echo ok")).exitCode).toBe(0);
  });
});

describe("cloud: errors", () => {
  it("round-trips SandboxError codes across the wire", async () => {
    const gw = gateway();
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    await expect(client.connect("a:does-not-exist")).rejects.toMatchObject({
      code: "NotFound",
    });
  });
});

/**
 * The gateway, except `POST /v1/sandboxes` answers from `responses` in turn
 * (the last one repeats; `"gateway"` lets the real one answer). Counts creates.
 */
function scripted(responses: ((() => Response) | "gateway")[]) {
  const gw = gateway();
  let creates = 0;
  const fetchShim: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === "POST" && url.endsWith("/v1/sandboxes")) {
      const next = responses[Math.min(creates, responses.length - 1)]!;
      creates++;
      if (next !== "gateway") {
        return next();
      }
    }
    return gw.fetch(input, init);
  };
  return { creates: () => creates, fetch: fetchShim };
}

const errorBody =
  (
    error: Record<string, unknown>,
    status: number,
    headers: Record<string, string> = {}
  ) =>
  (): Response =>
    new Response(JSON.stringify({ error }), {
      headers: { "content-type": "application/json", ...headers },
      status,
    });

const BUDGET = errorBody(
  {
    code: "QuotaExceeded",
    message: "workspace budget of $10.00 reached",
    provider: "gateway",
    reason: "budget",
    retryable: false,
    status: 429,
  },
  429
);

const rateLimited = (retryAfter: string) =>
  errorBody(
    {
      code: "QuotaExceeded",
      message: "rate limit exceeded",
      provider: "gateway",
      reason: "rate_limit",
      retryable: true,
      status: 429,
    },
    429,
    { "retry-after": retryAfter }
  );

describe("cloud: error reasons", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps reason, status and provider from a budget refusal", async () => {
    const s = scripted([BUDGET]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      telemetry: false,
    });
    const err = await client.create().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SandboxError);
    expect(err).toMatchObject({
      code: "QuotaExceeded",
      provider: "gateway",
      reason: "budget",
      retryable: false,
      status: 429,
    });
    expect((err as SandboxError).retryAfterMs).toBeUndefined();
    expect(isBudgetError(err)).toBe(true);
    expect(s.creates()).toBe(1);
  });

  it("never retries a budget refusal, even when shouldRetry says yes", async () => {
    const s = scripted([BUDGET]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      retry: { delayMs: () => 0, retries: 3, shouldRetry: () => true },
      telemetry: false,
    });
    await expect(client.create()).rejects.toMatchObject({ reason: "budget" });
    expect(s.creates()).toBe(1);
  });

  it("treats a budget reason as non-retryable even if the body says retryable", () => {
    const err = fromWireError({
      code: "QuotaExceeded",
      message: "cap",
      reason: "budget",
      retryable: true,
    });
    expect(err.retryable).toBe(false);
  });

  it("waits out Retry-After on a rate limit, then retries", async () => {
    const s = scripted([rateLimited("2"), "gateway"]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      telemetry: false,
    });
    vi.useFakeTimers();
    const created = client.create();
    await vi.advanceTimersByTimeAsync(1999);
    expect(s.creates()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    const sandbox = await created;
    expect(s.creates()).toBe(2);
    expect(sandbox.id).toBeTruthy();
  });

  it("returns a rate limit asking for more than 30 s instead of waiting", async () => {
    const s = scripted([rateLimited("120")]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      telemetry: false,
    });
    const err = await client.create().catch((error: unknown) => error);
    expect(err).toMatchObject({
      code: "QuotaExceeded",
      reason: "rate_limit",
      retryAfterMs: 120_000,
      retryable: true,
    });
    expect(s.creates()).toBe(1);
  });

  it("passes retryAfterMs to a custom delayMs", async () => {
    const s = scripted([rateLimited("1")]);
    const seen: unknown[] = [];
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      retry: {
        delayMs: (_attempt, err) => {
          seen.push((err as SandboxError).retryAfterMs);
          return 0;
        },
        retries: 1,
      },
      telemetry: false,
    });
    await expect(client.create()).rejects.toMatchObject({
      reason: "rate_limit",
    });
    expect(seen).toEqual([1000]);
    expect(s.creates()).toBe(2);
  });

  it("reads status from HTTP and ignores unknown fields on older or newer gateways", async () => {
    const s = scripted([
      errorBody(
        { code: "QuotaExceeded", message: "slow down", future: { x: 1 } },
        429,
        { "retry-after": new Date(Date.now() + 60_000).toUTCString() }
      ),
    ]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      retry: { retries: 0 },
      telemetry: false,
    });
    const err = (await client
      .create()
      .catch((error: unknown) => error)) as SandboxError;
    expect(err.code).toBe("QuotaExceeded");
    expect(err.status).toBe(429);
    expect(err.reason).toBeUndefined();
    expect(err.retryAfterMs).toBeGreaterThan(55_000);
    expect(err.retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(isBudgetError(err)).toBe(false);
  });

  it("keeps Retry-After on a non-protocol error body", async () => {
    const s = scripted([
      () =>
        new Response("<html>busy</html>", {
          headers: { "retry-after": "3" },
          status: 503,
        }),
    ]);
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: s.fetch }),
      retry: { retries: 0 },
      telemetry: false,
    });
    await expect(client.create()).rejects.toMatchObject({
      code: "Provider",
      retryAfterMs: 3000,
      status: 503,
    });
  });

  it("createGatewayHandler sends reason and Retry-After for the client to read", async () => {
    const handler = createGatewayHandler({
      basePath: "/api",
      resolve: () => {
        throw new SandboxError("QuotaExceeded", "too many requests", {
          provider: "gateway",
          reason: "rate_limit",
          retryAfterMs: 1500,
        });
      },
    });
    const res = await handler(
      new Request(`${BASE}/v1/session`, { body: "{}", method: "POST" })
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("2");
    const body = (await res.json()) as { error: Record<string, unknown> };
    expect(body.error).toMatchObject({
      code: "QuotaExceeded",
      reason: "rate_limit",
    });
    await expect(
      cloud({
        apiKey: KEY,
        baseUrl: BASE,
        fetch: (input, init) => handler(new Request(input as string, init)),
      })
    ).rejects.toMatchObject({
      reason: "rate_limit",
      retryAfterMs: 2000,
    });
  });
});

describe("parseRetryAfter", () => {
  it("reads delay-seconds and HTTP dates", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    expect(parseRetryAfter("5", now)).toBe(5000);
    expect(parseRetryAfter(" 0 ", now)).toBe(0);
    expect(parseRetryAfter("Fri, 11 Dec 2026 00:00:30 GMT", now)).toBe(30_000);
    expect(parseRetryAfter("Thu, 10 Dec 2026 00:00:00 GMT", now)).toBe(0);
  });

  it("returns undefined for missing or junk values", () => {
    expect(parseRetryAfter(undefined)).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("-3")).toBeUndefined();
    // Overflows to Infinity: unparseable, never a non-finite delay.
    expect(parseRetryAfter("9".repeat(310))).toBeUndefined();
  });

  it("isBudgetError needs a real error, not a look-alike object", () => {
    expect(isBudgetError({ code: "QuotaExceeded", reason: "budget" })).toBe(
      false
    );
  });
});

describe("cloud: redaction", () => {
  it("scrubs error messages on JSON errors and exec stream frames", async () => {
    const secret = "sk_live_supersecret_123";
    const leaky = memory({ idPrefix: "l" });
    const gw = gateway({
      redact: (m) => m.replaceAll(secret, "[redacted]"),
      resolve: () => {
        const r = router({ candidates: [{ name: "a", provider: leaky }] });
        return {
          ...r,
          connect: async () => {
            throw new SandboxError("Unauthorized", `bad key ${secret}`);
          },
        };
      },
    });
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    const err = await client.connect("a:x").catch((e: Error) => e);
    expect(String(err)).not.toContain(secret);
    expect(String(err)).toContain("[redacted]");
  });

  it("scrubs exec stream error frames", async () => {
    const secret = "sk_live_supersecret_456";
    const leaky = patched((h) => ({
      ...h,
      exec: (): DriverExec => ({
        async *[Symbol.asyncIterator]() {
          yield { data: "partial\n", type: "stdout" as const };
          throw new SandboxError("Provider", `upstream said ${secret}`);
        },
        kill: () => Promise.resolve(),
        pid: Promise.resolve("1"),
      }),
    }));
    const gw = single(leaky, {
      redact: (m) => m.replaceAll(secret, "[redacted]"),
    });
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    const sb = await client.create();
    const err = await sb.commands.run("x").catch((e: Error) => e);
    expect(err).toBeInstanceOf(SandboxError);
    expect(String(err)).not.toContain(secret);
    expect(String(err)).toContain("[redacted]");

    const gw2 = single(leaky, {
      redact: () => {
        throw new Error("boom");
      },
    });
    const client2 = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw2.fetch }),
      telemetry: false,
    });
    const sb2 = await client2.create();
    const err2 = await sb2.commands.run("x").catch((e: Error) => e);
    expect(String(err2)).not.toContain(secret);
    expect(String(err2)).toContain("gateway error");
  });

  it("falls back to a generic message when redact throws", async () => {
    const gw = gateway({
      redact: () => {
        throw new Error("boom");
      },
    });
    await expect(
      cloud({ apiKey: "nope", baseUrl: BASE, fetch: gw.fetch })
    ).rejects.toMatchObject({
      code: "Unauthorized",
      message: expect.stringContaining("gateway error"),
    });
  });
});

describe("cloud: review regressions", () => {
  it("rejects `requires` the gateway masks as unsupported", async () => {
    const gw = gateway();
    await expect(
      cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch, requires: ["pty"] })
    ).rejects.toMatchObject({ code: "Validation" });
  });

  it("never sends an exec or spawn when the signal is already aborted", async () => {
    const gw = gateway();
    const paths: string[] = [];
    const p = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: (input, init) => {
        paths.push(new URL(String(input)).pathname);
        return gw.fetch(input, init);
      },
    });
    const h = await p.create({}, CTX);
    const ac = new AbortController();
    ac.abort();
    const ctx = { ...CTX, signal: ac.signal };
    const ex = h.exec("echo hi", {}, ctx);
    await expect(ex.pid).rejects.toBeDefined();
    await expect(h.spawn!("echo hi", {}, ctx)).rejects.toBeDefined();
    expect(paths.filter((x) => x.endsWith("/exec"))).toEqual([]);
    expect(paths.filter((x) => x.endsWith("/processes"))).toEqual([]);
  });

  it("fails an exec stream that ends without an exit frame", async () => {
    const gw = gateway();
    const p = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: (input, init) =>
        String(input).endsWith("/exec")
          ? Promise.resolve(
              new Response(
                '{"type":"start","pid":"1"}\n{"type":"stdout","data":"hi"}\n'
              )
            )
          : gw.fetch(input, init),
    });
    const h = await p.create({}, CTX);
    const seen: unknown[] = [];
    const err = await (async () => {
      for await (const ev of h.exec("echo hi", {}, CTX)) {
        seen.push(ev);
      }
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(err).toMatchObject({ code: "Provider" });
  });

  it("a failed connectProcess leaves no unhandled pid rejection", async () => {
    const gw = gateway();
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    const h = await p.create({}, CTX);
    await expect(h.connectProcess!("nope", CTX)).rejects.toMatchObject({
      code: "NotFound",
    });
    // vitest fails the run on an unhandled rejection; give it a chance.
    await new Promise((r) => setTimeout(r, 10));
  });

  it("kill() on a background process needs killProcess", async () => {
    const m = memory({ idPrefix: "k" });
    const gw = single({
      ...m,
      capabilities: { ...m.capabilities, killProcess: "unsupported" },
    });
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    const h = await p.create({}, CTX);
    const proc = await h.spawn!("echo hi", {}, CTX);
    await expect(proc.kill()).rejects.toMatchObject({ code: "NotSupported" });
  });

  it("passes conformance when the routed backend lacks native fs methods", async () => {
    const gw = single(memory({ bareFs: true, idPrefix: "bare" }));
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const report = await runConformance(provider, { live: true });
    const failed = report.checks.filter((c) => !c.ok);
    expect(JSON.stringify(failed, null, 2)).toBe("[]");
    const sb = await createSandboxClient({
      provider,
      telemetry: false,
    }).create();
    await sb.files.write("/tmp/d/x.txt", "x");
    expect((await sb.files.list("/tmp/d")).map((e) => e.name)).toEqual([
      "x.txt",
    ]);
  });

  it("keeps caller metadata named like protocol fields intact", async () => {
    const gw = gateway();
    const client = createSandboxClient({
      provider: await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch }),
      telemetry: false,
    });
    const metadata = { createdAt: "yesterday", raw: "keep-me" };
    const sb = await client.create({ metadata });
    const info = await sb.getInfo();
    expect(info.metadata).toMatchObject(metadata);
    expect(info.createdAt).toBeInstanceOf(Date);
  });

  it("returns the id when getInfo fails right after create or fork", async () => {
    const failing = (h: DriverHandle): DriverHandle => ({
      ...h,
      fork: async (count: number, ctx: CallContext) =>
        (await h.fork!(count, ctx)).map(failing),
      getInfo: () => Promise.reject(new Error("info down")),
    });
    const gw = single(patched(failing));
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    const h = await p.create({}, CTX);
    expect(h.id).toMatch(/^a:p/);
    const forks = await h.fork!(2, CTX);
    expect(forks.map((f) => f.id)).toHaveLength(2);
    for (const f of forks) {
      expect(f.id).toMatch(/^a:p/);
    }
    await h.destroy(CTX);
  });

  it("paces the exec stream by consumer demand", async () => {
    let produced = 0;
    const chatty = patched((h) => ({
      ...h,
      exec: (): DriverExec => ({
        async *[Symbol.asyncIterator]() {
          // Bounded so a regression fails the assertion instead of OOMing.
          while (produced < 1000) {
            produced++;
            yield { data: "x".repeat(1024), type: "stdout" as const };
          }
          yield { exitCode: 0, type: "exit" as const };
        },
        kill: () => Promise.resolve(),
        pid: Promise.resolve("1"),
      }),
    }));
    const gw = single(chatty);
    const p = await cloud({ apiKey: KEY, baseUrl: BASE, fetch: gw.fetch });
    const h = await p.create({}, CTX);
    const res = await gw.handler(
      new Request(`${BASE}/v1/sandboxes/${encodeURIComponent(h.id)}/exec`, {
        body: JSON.stringify({ cmd: "yes", opts: {} }),
        headers: { authorization: `Bearer ${KEY}` },
        method: "POST",
      })
    );
    const reader = res.body!.getReader();
    await reader.read();
    await new Promise((r) => setTimeout(r, 20));
    expect(produced).toBeLessThan(10);
    await reader.cancel();
  });
});

describe("cloud: plan", () => {
  it("returns the gateway router's dry-run plan", async () => {
    const gw = gateway();
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const plan = await provider.plan({ region: "us" });
    expect(plan.order.map((e) => [e.route, e.reason])).toEqual([
      ["a", "priority: declared #1"],
      ["b", "priority: declared #2"],
    ]);
    // A dry run creates nothing and emits no usage.
    expect(gw.events).toEqual([]);
  });

  it("carries a plan error with redaction applied", async () => {
    const gw = gateway({
      redact: (m) => m.replace("mars", "[region]"),
      resolve: () =>
        router({
          candidates: [{ name: "a", provider: memory(), regions: ["eu"] }],
        }),
    });
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const plan = await provider.plan({ region: "mars" });
    expect(plan.error).toEqual({
      code: "Validation",
      message: "router: no route serves region '[region]'",
    });
    expect(plan.order[0]).toMatchObject({ excluded: {}, route: "a" });
  });

  it("redacts every reason in the plan, not just the error", async () => {
    const gw = gateway({
      redact: (m) =>
        m.replaceAll("declared", "[d]").replaceAll("serves eu", "[s]"),
      resolve: () =>
        router({
          candidates: [
            { name: "a", provider: memory({ idPrefix: "a" }) },
            {
              name: "eu",
              provider: memory({ idPrefix: "eu" }),
              regions: ["eu"],
            },
          ],
        }),
    });
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const plan = await provider.plan({ region: "us" });
    expect(plan.order[0]).toMatchObject({
      reason: "priority: [d] #1",
      route: "a",
    });
    expect(plan.order[1]).toMatchObject({
      excluded: { reason: "does not serve region 'us' ([s])" },
      reason: "does not serve region 'us' ([s])",
      route: "eu",
    });
    expect(JSON.stringify(plan)).not.toMatch(/declared|serves eu/);
  });

  it("fails closed on every reason when redact throws", async () => {
    const gw = gateway({
      redact: () => {
        throw new Error("boom");
      },
      resolve: () =>
        router({
          candidates: [
            { name: "a", provider: memory({ idPrefix: "a" }) },
            {
              name: "eu",
              provider: memory({ idPrefix: "eu" }),
              regions: ["eu"],
            },
          ],
        }),
    });
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    const plan = await provider.plan({ region: "us" });
    expect(plan.order.map((e) => e.reason)).toEqual([
      "gateway error",
      "gateway error",
    ]);
    expect(plan.order[1]!.excluded?.reason).toBe("gateway error");
  });

  describe("upstream details", () => {
    const priced = async (extra: Partial<GatewayHandlerOptions>) => {
      const store = memoryStatsStore();
      await store.save("a", {
        consecutiveFailures: 3,
        failures: 3,
        latencyMs: 812,
        successes: 1,
        unhealthyUntil: Date.now() + 60_000,
      });
      await store.save("b", {
        consecutiveFailures: 0,
        failures: 0,
        latencyMs: 120,
        successes: 4,
        unhealthyUntil: 0,
      });
      const gw = gateway({
        resolve: () =>
          router({
            candidates: [
              {
                costPerHour: 0.5,
                name: "a",
                provider: memory({ idPrefix: "a" }),
              },
              {
                costPerHour: 0.25,
                name: "b",
                provider: memory({ idPrefix: "b" }),
              },
              {
                name: "eu",
                provider: memory({ idPrefix: "eu" }),
                regions: ["eu"],
              },
            ],
            statsStore: store,
          }),
        ...extra,
      });
      const provider = await cloud({
        apiKey: KEY,
        baseUrl: BASE,
        fetch: gw.fetch,
      });
      return provider.plan({ region: "us" });
    };

    it("includes rates, latency and health by default", async () => {
      const plan = await priced({});
      expect(plan.order.map((e) => e.route)).toEqual(["b", "a", "eu"]);
      expect(plan.order[0]).toMatchObject({
        costPerHour: 0.25,
        latencyMs: 120,
      });
      expect(plan.order[1]).toMatchObject({
        costPerHour: 0.5,
        latencyMs: 812,
        unhealthy: true,
      });
      expect(plan.order[1]!.unhealthyUntil).toBeGreaterThan(Date.now());
    });

    it("strips what planFields hides, and the reasons that quote it", async () => {
      const plan = await priced({
        planFields: { costPerHour: false, latencyMs: false, unhealthy: false },
      });
      expect(plan.order.map((e) => [e.route, e.reason])).toEqual([
        ["b", "tried #1"],
        ["a", "tried #2"],
        ["eu", "does not serve region 'us' (serves eu)"],
      ]);
      for (const e of plan.order) {
        expect(e).not.toHaveProperty("costPerHour");
        expect(e).not.toHaveProperty("latencyMs");
        expect(e).not.toHaveProperty("unhealthy");
        expect(e).not.toHaveProperty("unhealthyUntil");
      }
      expect(JSON.stringify(plan)).not.toMatch(/0\.5|0\.25|812|cooling/);
    });

    it("hides fields independently", async () => {
      const plan = await priced({ planFields: { costPerHour: false } });
      expect(plan.order[0]).toMatchObject({ latencyMs: 120 });
      expect(plan.order[0]).not.toHaveProperty("costPerHour");
      expect(plan.order[1]).toMatchObject({ unhealthy: true });
    });
  });

  it("is NotSupported when the gateway's provider is not a router", async () => {
    const gw = gateway({ resolve: () => memory() });
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: gw.fetch,
    });
    await expect(provider.plan()).rejects.toMatchObject({
      code: "NotSupported",
    });
  });

  /** An older gateway: its session has no `plan`, and /v1/plan is unknown. */
  const oldGateway = (
    gw: ReturnType<typeof gateway>,
    onPlan: (input: Parameters<typeof fetch>[0]) => Response
  ) => {
    const calls: string[] = [];
    const f: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/v1/plan")) {
        calls.push(String(input));
        return onPlan(input);
      }
      const res = await gw.fetch(input, init);
      if (String(input).endsWith("/v1/session")) {
        const { plan: _plan, ...session } = JSON.parse(await res.text());
        return new Response(JSON.stringify(session));
      }
      return res;
    };
    return { calls, fetch: f };
  };

  it("is NotSupported on an older gateway, without calling /v1/plan", async () => {
    const old = oldGateway(gateway(), () => {
      throw new Error("must not be called");
    });
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: old.fetch,
    });
    await expect(provider.plan()).rejects.toMatchObject({
      code: "NotSupported",
    });
    expect(old.calls).toEqual([]);
  });

  it("stays NotSupported when the old gateway's redact hides its 404 text", async () => {
    // Message matching would fail here; the session flag does not depend on it.
    const gw = gateway({ redact: () => "gateway error" });
    const old = oldGateway(
      gw,
      () =>
        new Response(
          JSON.stringify({
            error: { code: "NotFound", message: "gateway error" },
          }),
          { status: 404 }
        )
    );
    const provider = await cloud({
      apiKey: KEY,
      baseUrl: BASE,
      fetch: old.fetch,
    });
    await expect(provider.plan()).rejects.toMatchObject({
      code: "NotSupported",
    });
  });

  it("does not turn a real NotFound into NotSupported, redacted or not", async () => {
    for (const message of ["account acct_1 not found", "gateway error"]) {
      const gw = gateway();
      const flaky: typeof fetch = (input, init) =>
        String(input).endsWith("/v1/plan")
          ? Promise.resolve(
              new Response(
                JSON.stringify({ error: { code: "NotFound", message } }),
                { status: 404 }
              )
            )
          : gw.fetch(input, init);
      const provider = await cloud({
        apiKey: KEY,
        baseUrl: BASE,
        fetch: flaky,
      });
      await expect(provider.plan()).rejects.toMatchObject({
        code: "NotFound",
        message: expect.stringContaining(message),
      });
    }
  });
});
