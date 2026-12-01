/** Real published SDK serialization and stream parsing, with an offline transport. */
import { describe, expect, it } from "vitest";

import { createSandboxClient } from "../index.js";
import { boat } from "./index.js";

// Boat 1.14.1 documents Node >=18 and has no stricter package engines field.
// The adapter's fake tests never load it; these tests load it only at execution.
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const value of source) result.push(value);
  return result;
}

describe("Boat published SDK transport", () => {
  it("uses native auth, create body, idempotency, query filters, signed files, streams and delete", async () => {
    const calls: { url: URL; init: RequestInit }[] = [];
    const sandbox = {
      id: "bx-test",
      name: "test",
      state: "ready",
      desktopAvailable: true,
      snapshotAvailable: false,
      labels: { team: "sdk" },
    };
    const json = (data: unknown) => Response.json(data);
    const transport: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      if (url.hostname === "transfer.invalid") {
        expect(new Headers(init.headers).get("authorization")).toBeNull();
        if (init.method === "PUT") {
          expect(
            new Uint8Array(await new Response(init.body).arrayBuffer())
          ).toEqual(new Uint8Array([0, 255, 128]));
          return new Response(null);
        }
        return new Response(new Uint8Array([0, 255, 128]));
      }
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer fake-key"
      );
      if (url.pathname === "/api/v1/sandboxes" && init.method === "POST")
        return json({
          ok: true,
          type: "sandbox.created",
          status: "ready",
          ttlSeconds: 60,
          sandbox,
        });
      if (url.pathname === "/api/v1/sandboxes" && init.method === "GET")
        return json({
          ok: true,
          type: "sandbox.list",
          sandboxes: [sandbox],
          pageInfo: { hasMore: false, nextCursor: null, limit: 100 },
        });
      if (url.pathname.endsWith("/commands") && init.method === "POST")
        return json({
          ok: true,
          type: "command.started",
          success: true,
          processId: 42,
          pid: 42,
          command: "echo hi",
          startedAt: new Date().toISOString(),
        });
      if (url.pathname.endsWith("/commands/42/stream"))
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // Split within a multibyte character and within a JSON frame.
              const encoded = new TextEncoder().encode(
                '{"type":"stdout","data":"héllo"}\n{"type":"stderr","data":"oops"}\n{"type":"exit","exitCode":7}\n'
              );
              for (let i = 0; i < encoded.length; i += 3)
                controller.enqueue(encoded.slice(i, i + 3));
              controller.close();
            },
          })
        );
      if (url.pathname.endsWith("/files/upload-url"))
        return json({
          ok: true,
          type: "file.upload_url",
          url: "https://transfer.invalid/upload",
          method: "PUT",
          path: "/tmp/a",
          expiresAt: new Date().toISOString(),
        });
      if (url.pathname.endsWith("/files/download-url"))
        return json({
          ok: true,
          type: "file.download_url",
          url: "https://transfer.invalid/download",
          method: "GET",
          path: "/tmp/a",
          expiresAt: new Date().toISOString(),
        });
      if (url.pathname.endsWith("/host"))
        return json({
          ok: true,
          type: "port.hosted",
          port: 8080,
          url: "https://test-8080.on.boat.dev/?_token=secret",
          isProtected: true,
        });
      if (url.pathname.endsWith("/bx-test") && init.method === "DELETE")
        return json({
          ok: true,
          type: "sandbox.deleting",
          operation: {
            id: "op",
            status: "completed",
            kind: "sandbox",
            targetId: "bx-test",
            reason: "explicit",
            attemptCount: 1,
            requestedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          },
        });
      if (url.pathname.endsWith("/bx-test") && init.method === "GET")
        return json({ ok: true, type: "sandbox.info", sandbox });
      throw new Error(
        `Unexpected transport call ${init.method} ${url.pathname}`
      );
    };
    const client = createSandboxClient({
      provider: boat({ apiKey: "fake-key" }),
      fetch: transport,
      telemetry: false,
    });
    const s = await client.create({
      idempotencyKey: "test-idem",
      env: { X: "y" },
      ports: [8080],
      previewVisibility: "private",
    });
    const create = calls.find(
      (c) => c.init.method === "POST" && c.url.pathname === "/api/v1/sandboxes"
    )!;
    expect(new Headers(create.init.headers).get("idempotency-key")).toBe(
      "test-idem"
    );
    expect(JSON.parse(String(create.init.body))).toMatchObject({
      env: { X: "y" },
      hostedPorts: [{ port: 8080, public: false }],
      noEnv: true,
    });
    expect(await s.commands.run("echo hi")).toEqual({
      stdout: "héllo",
      stderr: "oops",
      exitCode: 7,
    });
    await s.files.write("/tmp/a", new Uint8Array([0, 255, 128]));
    expect(await (await s.files.read("/tmp/a")).bytes()).toEqual(
      new Uint8Array([0, 255, 128])
    );
    expect(
      (await s.ports!.expose(8080, { visibility: "private" })).auth
    ).toEqual({ type: "query", param: "_token", token: "secret" });
    expect(
      JSON.parse(
        String(calls.find((c) => c.url.pathname.endsWith("/host"))!.init.body)
      )
    ).toEqual({ port: 8080, public: false });
    await collect(client.list({ metadata: { team: "sdk" }, state: "running" }));
    expect(
      calls
        .find(
          (c) =>
            c.url.pathname === "/api/v1/sandboxes" && c.init.method === "GET"
        )!
        .url.searchParams.getAll("label")
    ).toEqual(["team=sdk"]);
    await s.destroy();
    expect(
      new Headers(
        calls.find((c) => c.init.method === "DELETE")!.init.headers
      ).get("x-ascii-confirm-delete")
    ).toBe("bx-test");
  });

  it("maps real ResponseError HTTP status without creating on verify", async () => {
    for (const [status, code] of [
      [401, "Unauthorized"],
      [403, "Unauthorized"],
      [404, "NotFound"],
      [409, "Conflict"],
      [429, "QuotaExceeded"],
      [504, "Timeout"],
    ] as const) {
      const transport = async () =>
        Response.json({ error: { message: "rejected" } }, { status });
      const client = createSandboxClient({
        provider: boat({ apiKey: "fake" }),
        fetch: transport,
        telemetry: false,
      });
      // verify() returns a discriminated result instead of throwing.
      const result = await client.verify();
      expect(result).toMatchObject({ ok: false, error: { code } });
    }
  });
});
