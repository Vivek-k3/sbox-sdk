import { describe, expect, it } from "vitest";

import { createSandboxClient } from "../index.js";
import { maritime } from "./index.js";

describe("Maritime published SDK without module mocking", () => {
  it("authenticates verify with the injected transport without any mutation", async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init });
      return Response.json({ sandboxes: [], nextCursor: null });
    };
    const client = createSandboxClient({
      provider: maritime({
        apiKey: "mk_offline",
        baseUrl: "https://maritime.invalid",
      }),
      fetch,
      telemetry: false,
    });
    expect(await client.verify()).toEqual({ ok: true, provider: "maritime" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "https://maritime.invalid/api/sandboxes/ephemeral"
    );
    expect(requests[0]?.init?.method).toBe("GET");
    expect(new Headers(requests[0]?.init?.headers).get("Authorization")).toBe(
      "Bearer mk_offline"
    );
  });
  it("uses native error decoding for bad authentication", async () => {
    const fetch: typeof globalThis.fetch = async () =>
      Response.json(
        { code: "scope_missing", message: "requires sandboxes" },
        { status: 403 }
      );
    const client = createSandboxClient({
      provider: maritime({ apiKey: "mk_offline" }),
      fetch,
      telemetry: false,
    });
    expect(await client.verify()).toMatchObject({
      ok: false,
      error: { code: "Unauthorized", status: 403 },
    });
  });
  it("serializes ephemeral creation and rejects a malformed success response", async () => {
    let request: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      request = init;
      return Response.json({ id: "missing-required-fields" });
    };
    const client = createSandboxClient({
      provider: maritime({ apiKey: "mk_offline", timeLimitMinutes: 5 }),
      fetch,
      telemetry: false,
      retry: { retries: 0 },
    });
    await expect(
      client.create({
        template: "python",
        idempotencyKey: "stable",
        lifecycle: { idleTimeoutMs: 60_000 },
      })
    ).rejects.toMatchObject({ code: "Provider" });
    expect(new Headers(request?.headers).get("Idempotency-Key")).toBe("stable");
    expect(JSON.parse(String(request?.body))).toMatchObject({
      from: "python",
      idleMinutes: 1,
      timeLimitMinutes: 5,
    });
  });
});
