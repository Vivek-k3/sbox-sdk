import type { Machine, Operation } from "@insforge/instabox-sdk";
/** Transport probes run the actual published SDK with an offline HTTP server. */
import { describe, expect, it } from "vitest";

import type { CallContext } from "../adapter/index.js";
import { instabox } from "./index.js";

function machine(id: string): Machine {
  return {
    id,
    name: id,
    desiredState: "running",
    state: "running",
    revision: 1,
    operationId: null,
    template: { id: "agent-browser", version: "1", digest: "sha256:test" },
    spec: { vcpus: 4, memMiB: 8192, persistentDiskGiB: 20 },
    storage: {
      sizeGiB: 20,
      mountPath: "/data",
      persistent: true,
      synced: true,
    },
    runtime: { ready: true },
    metadata: { team: "sdk" },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}
const op = (type: Operation["type"]): Operation => ({
  id: "op1",
  machineId: "m1",
  type,
  state: "succeeded",
  error: null,
  createdAt: "",
  updatedAt: "",
});

describe("Instabox real SDK transport", () => {
  it("paginates the real SDK list and preserves server filters and auth", async () => {
    const requests: Request[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      requests.push(req);
      const page2 = new URL(req.url).searchParams.has("cursor");
      return Response.json({
        machines: [machine(page2 ? "m2" : "m1")],
        nextCursor: page2 ? null : "page-2",
      });
    };
    const p = instabox({ apiKey: "offline", apiUrl: "https://offline.test" });
    const out = [];
    for await (const row of p.list!(
      { metadata: { team: "sdk" } },
      { attempt: 1, fetch: fetcher }
    ))
      out.push(row.id);
    expect(out).toEqual(["m1", "m2"]);
    expect(requests).toHaveLength(2);
    expect(new URL(requests[1]!.url).searchParams.get("cursor")).toBe("page-2");
    expect(new URL(requests[0]!.url).searchParams.getAll("metadata")).toEqual([
      "team:sdk",
    ]);
    expect(
      requests.every((r) => r.headers.get("X-API-Key") === "offline")
    ).toBe(true);
  });
  it("retries with stable JSON/idempotency and actually deletes disks", async () => {
    const posts: { key: string | null; body: unknown }[] = [];
    const deletes: Request[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === "/v1/templates")
        return Response.json({
          templates: [{ id: "agent-browser", latest: true }],
        });
      if (path === "/v1/machines" && req.method === "POST") {
        posts.push({
          key: req.headers.get("Idempotency-Key"),
          body: await req.json(),
        });
        return Response.json(op("create"));
      }
      if (path === "/v1/machines/m1" && req.method === "DELETE") {
        deletes.push(req);
        return Response.json(op("delete"));
      }
      if (path === "/v1/machines/m1") return Response.json(machine("m1"));
      throw new Error(`Unexpected request ${req.method} ${req.url}`);
    };
    const p = instabox({ apiKey: "offline", apiUrl: "https://offline.test" });
    const ctx: CallContext = {
      attempt: 1,
      fetch: fetcher,
      idempotencyKey: "stable-create",
    };
    const a = await p.create({ env: { ONLY_IN_CLIENT: "value" } }, ctx);
    const b = await p.create(
      { env: { ONLY_IN_CLIENT: "value" } },
      { ...ctx, attempt: 2 }
    );
    expect(a.id).toBe(b.id);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual(posts[1]);
    expect(posts[0]!.key).toBe("stable-create");
    expect(posts[0]!.body).toMatchObject({
      name: expect.stringMatching(/^sbox-/),
      templateId: "agent-browser",
    });
    expect(posts[0]!.body).not.toHaveProperty("envs");
    await a.destroy(ctx);
    expect(deletes[0]!.headers.get("X-Confirm-Delete")).toBe("m1");
  });
  it("verify is a single authenticated read and maps SDK auth failure", async () => {
    const methods: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      methods.push(new Request(input, init).method);
      return Response.json(
        {
          error: {
            code: "unauthorized",
            message: "invalid key",
            retryable: false,
          },
        },
        { status: 401 }
      );
    };
    const p = instabox({ apiKey: "offline" });
    try {
      await p.verify!({ attempt: 1, fetch: fetcher });
      expect.unreachable();
    } catch (error) {
      expect(p.mapError!(error)).toMatchObject({ code: "Unauthorized" });
    }
    expect(methods).toEqual(["GET"]);
  });
});
