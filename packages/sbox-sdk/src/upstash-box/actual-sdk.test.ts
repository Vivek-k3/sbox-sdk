/** Exercise the installed SDK's real constructors and HTTP serialization without network access. */
import { EphemeralBox } from "@upstash/box";
import type { EphemeralBoxData } from "@upstash/box";
import { afterEach, describe, expect, it, vi } from "vitest";

import { upstashBox } from "./index.js";

const data = {
  created_at: 1,
  ephemeral: true,
  expires_at: 259_201,
  id: "ephemeral-sdk-test",
  labels: ["team:sdk"],
  name: "test-worker",
  network_policy: { mode: "deny-all" },
  status: "idle",
  updated_at: 1,
} satisfies EphemeralBoxData;
const ctx = { attempt: 1, fetch: globalThis.fetch };

afterEach(() => vi.unstubAllGlobals());

describe("Upstash ephemeral mode with the actual 0.8.1 SDK", () => {
  it.each([undefined, "snap-test"])(
    "serializes creation without polling, snapshot %s",
    async (fromSnapshot) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json(data));
      vi.stubGlobal("fetch", fetch);
      const h = await upstashBox({
        apiKey: "offline",
        ephemeral: true,
        enableTelemetry: false,
      }).create(
        {
          fromSnapshot,
          template: "python",
          lifecycle: { maxAgeMs: 60_001 },
          network: { mode: "block-all" },
          metadata: { team: "sdk" },
          env: { HELLO: "world" },
        },
        ctx
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe(
        `https://us-east-1.box.upstash.com/v2/box${fromSnapshot ? "/from-snapshot" : ""}`
      );
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({
        ephemeral: true,
        ttl: 61,
        runtime: "python",
        labels: ["team:sdk"],
        env_vars: { HELLO: "world" },
        network_policy: { mode: "deny-all" },
        ...(fromSnapshot ? { snapshot_id: fromSnapshot } : {}),
      });
      expect(h.raw).toBeInstanceOf(EphemeralBox);
      expect(h.raw.expiresAt).toBe(data.expires_at);
      expect(h.raw.networkPolicy).toEqual({ mode: "deny-all" });
      expect(h).not.toHaveProperty("pause");
      expect(h).not.toHaveProperty("exposePort");
    }
  );

  it("connects using real Box GET and EphemeralBox composition, then reads live state", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json(data));
    vi.stubGlobal("fetch", fetch);
    const p = upstashBox({
      apiKey: "offline",
      ephemeral: true,
      enableTelemetry: false,
    });
    const h = await p.connect(data.id, ctx);
    expect(h.raw).toBeInstanceOf(EphemeralBox);
    expect(h.raw.expiresAt).toBe(data.expires_at);
    expect(await h.getInfo(ctx)).toMatchObject({
      id: data.id,
      name: "test-worker",
      metadata: { team: "sdk" },
      state: "running",
    });
    expect(
      fetch.mock.calls.every(([url]) =>
        String(url).endsWith(`/v2/box/${data.id}`)
      )
    ).toBe(true);
    fetch.mockImplementation(async () =>
      Response.json({ ...data, status: "paused" })
    );
    expect((await h.getInfo(ctx)).state).toBe("paused");
    expect(h).not.toHaveProperty("setEgressPolicy");
  });
  it.each([undefined, "invalid", Number.NaN])(
    "rejects malformed ephemeral expiry %s",
    async (expires_at) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () => Response.json({ ...data, expires_at }));
      vi.stubGlobal("fetch", fetch);
      await expect(
        upstashBox({ apiKey: "offline", ephemeral: true }).connect(data.id, ctx)
      ).rejects.toMatchObject({ code: "Validation" });
    }
  );
});
