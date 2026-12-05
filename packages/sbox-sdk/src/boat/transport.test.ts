/** Real published SDK serialization and stream parsing, with an offline transport. */
import { beforeAll, describe, expect, it, vi } from "vitest";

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
  // Load the real SDK once up front: a cold import under a loaded test run
  // can outlast the timing-sensitive cancellation tests' budgets.
  beforeAll(async () => {
    await import("@boatdev/sdk");
  }, 30_000);
  it.each(["pending", "running"])(
    "preserves %s command cancellation while the real SDK stop request stalls",
    async (phase) => {
      const sandbox = {
        id: "bx-cancel",
        name: "cancel",
        state: "ready",
        desktopAvailable: true,
        snapshotAvailable: false,
      };
      let releaseStart: () => void = () => undefined;
      let releaseStop: () => void = () => undefined;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      const stopGate = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      let submitted = false;
      let attached = false;
      let stopped = false;
      const transport: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/commands") && init?.method === "POST") {
          submitted = true;
          if (phase === "pending") await startGate;
          return Response.json({
            ok: true,
            type: "command.started",
            success: true,
            processId: 42,
            pid: 42,
            command: "sleep 30",
            startedAt: new Date().toISOString(),
          });
        }
        if (path.endsWith("/commands/42/stream")) {
          attached = true;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                init?.signal?.addEventListener(
                  "abort",
                  () => controller.error(init.signal?.reason),
                  { once: true }
                );
              },
            })
          );
        }
        if (path.endsWith("/commands/42") && init?.method === "DELETE") {
          stopped = true;
          await stopGate;
          return Response.json({
            ok: true,
            type: "command.stopped",
            processId: 42,
            running: false,
            signaled: true,
            command: null,
          });
        }
        return Response.json({ ok: true, type: "sandbox.info", sandbox });
      };
      const context = { attempt: 1, fetch: transport };
      const h = await boat({ apiKey: "fake", waitTimeoutMs: 500 }).connect(
        sandbox.id,
        context
      );
      const controller = new AbortController();
      const command = h.exec(
        "sleep 30",
        { signal: controller.signal, timeoutMs: 100 },
        context
      );
      try {
        await vi.waitFor(
          () => expect(phase === "pending" ? submitted : attached).toBe(true),
          { interval: 1 }
        );
        controller.abort();
        releaseStart();
        await vi.waitFor(() => expect(stopped).toBe(true), { interval: 1 });
        await new Promise((resolve) => setTimeout(resolve, 110));
        await expect(collect(command)).rejects.toMatchObject({
          code: "Timeout",
          aborted: true,
        });
        if (phase === "pending") expect(attached).toBe(false);
      } finally {
        releaseStart();
        releaseStop();
      }
    }
  );
  it("does not kill an existing PID on a real SDK attachment error; owned failures and explicit kill stop it", async () => {
    const sandbox = {
      id: "bx-attach",
      name: "attach",
      state: "ready",
      desktopAvailable: true,
      snapshotAvailable: false,
    };
    let stops = 0;
    const transport: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/stream"))
        return new Response('{"type":"error","message":"cannot attach"}\n');
      if (path.endsWith("/commands") && init?.method === "POST")
        return Response.json({
          ok: true,
          type: "command.started",
          success: true,
          processId: 42,
          pid: 42,
          command: "sleep 30",
          startedAt: new Date().toISOString(),
        });
      if (path.endsWith("/commands/42") && init?.method === "DELETE") {
        stops++;
        return Response.json({
          ok: true,
          type: "command.stopped",
          processId: 42,
          running: false,
          signaled: true,
          command: null,
        });
      }
      return Response.json({ ok: true, type: "sandbox.info", sandbox });
    };
    const context = { attempt: 1, fetch: transport };
    const h = await boat({ apiKey: "fake" }).connect(sandbox.id, context);
    const attached = await h.connectProcess!("42", context);
    await expect(collect(attached)).rejects.toMatchObject({ code: "Provider" });
    expect(stops).toBe(0);
    await attached.kill();
    expect(stops).toBe(1);
    await expect(
      collect(h.exec("sleep 30", {}, context))
    ).rejects.toMatchObject({ code: "Provider" });
    await vi.waitFor(() => expect(stops).toBe(2), { interval: 1 });
  });
  it("replays an accepted fork child through real FetchError and in-progress 409, then deletes the recovered VM on boot failure", async () => {
    const sandbox = {
      id: "bx-parent",
      name: "parent",
      state: "ready",
      desktopAvailable: true,
      snapshotAvailable: false,
      network: { mode: "open", allow: [], status: "none", updatedAt: null },
    };
    const child = {
      ...sandbox,
      id: "bx-child",
      state: "error",
      error: "boot failed",
    };
    const keys: (string | null)[] = [];
    const bodies: string[] = [];
    const deletes: string[] = [];
    let saved: { name: string; sandboxId: string } | undefined;
    const transport: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/v1/sandboxes" && init?.method === "POST") {
        keys.push(new Headers(init.headers).get("idempotency-key"));
        bodies.push(String(init.body));
        if (keys.length === 1) throw new TypeError("accepted response lost");
        if (keys.length === 2)
          return Response.json(
            { ok: false, error: { code: "idempotency_in_progress" } },
            { status: 409 }
          );
        return Response.json({
          ok: true,
          type: "sandbox.created",
          status: "starting",
          ttlSeconds: null,
          sandbox: { ...child, state: "provisioning" },
        });
      }
      if (path === "/api/v1/saved-snapshots" && init?.method === "POST") {
        const body: unknown = JSON.parse(String(init.body));
        if (
          !body ||
          typeof body !== "object" ||
          !("name" in body) ||
          typeof body.name !== "string" ||
          !("sandboxId" in body) ||
          typeof body.sandboxId !== "string"
        )
          throw new Error("invalid save");
        saved = { name: body.name, sandboxId: body.sandboxId };
        return Response.json({
          ok: true,
          type: "snapshot.saved.saving",
          status: "saving",
          snapshot: {
            name: saved.name,
            sourceSandboxId: saved.sandboxId,
            status: "saving",
            createdAt: new Date().toISOString(),
          },
        });
      }
      if (path.includes("/saved-snapshots/")) {
        if (init?.method === "DELETE")
          return Response.json({
            ok: true,
            type: "snapshot.saved.deleted",
            status: "deleted",
            name: saved?.name,
          });
        if (!saved)
          return Response.json(
            { error: { code: "snapshot_not_found" } },
            { status: 404 }
          );
        return Response.json({
          ok: true,
          type: "snapshot.saved.info",
          snapshot: {
            name: saved.name,
            sourceSandboxId: saved.sandboxId,
            status: "ready",
            snapshotId: "artifact",
            createdAt: new Date().toISOString(),
          },
        });
      }
      if (path.endsWith("/network"))
        return Response.json({
          ok: true,
          type: "network.info",
          network: sandbox.network,
        });
      if (init?.method === "DELETE") {
        deletes.push(path);
        return Response.json({
          ok: true,
          type: "sandbox.deleting",
          operation: {
            id: "op",
            kind: "sandbox",
            targetId: child.id,
            reason: "explicit",
            status: "completed",
            attemptCount: 1,
            requestedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          },
        });
      }
      return Response.json({
        ok: true,
        type: "sandbox.info",
        sandbox: path.endsWith(child.id) ? child : sandbox,
      });
    };
    const context = {
      attempt: 1,
      fetch: transport,
      idempotencyKey: "parent-key",
    };
    const h = await boat({
      apiKey: "fake",
      waitTimeoutMs: 500,
      pollIntervalMs: 1,
    }).connect(sandbox.id, context);
    await expect(h.fork!(1, context)).rejects.toThrow("boot failed");
    expect(keys).toHaveLength(3);
    expect(keys[0]).toBeTruthy();
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toBe("parent-key");
    expect(new Set(bodies).size).toBe(1);
    expect(deletes).toEqual(["/api/v1/sandboxes/bx-child"]);
  });

  it.each(["idempotency_in_progress", "idempotency_key_reused"])(
    "classifies real structured 409 %s and preserves the public create key",
    async (code) => {
      const keys: (string | null)[] = [];
      let posts = 0;
      const sandbox = {
        id: "bx-replayed",
        name: "replayed",
        state: "ready",
        desktopAvailable: true,
        snapshotAvailable: false,
      };
      const transport: typeof fetch = async (_input, init) => {
        if (init?.method === "POST") {
          keys.push(new Headers(init.headers).get("idempotency-key"));
          if (++posts === 1)
            return Response.json(
              { ok: false, error: { code, message: "retry decision" } },
              { status: 409 }
            );
          return Response.json({
            ok: true,
            type: "sandbox.created",
            status: "ready",
            ttlSeconds: null,
            sandbox,
          });
        }
        return Response.json({ ok: true, type: "sandbox.info", sandbox });
      };
      const client = createSandboxClient({
        provider: boat({ apiKey: "fake" }),
        fetch: transport,
        retry: { retries: 2, delayMs: () => 0 },
        telemetry: false,
      });
      const result = client.create({ idempotencyKey: "same-public-key" });
      if (code === "idempotency_in_progress") {
        expect((await result).id).toBe(sandbox.id);
        expect(keys).toEqual(["same-public-key", "same-public-key"]);
      } else {
        await expect(result).rejects.toMatchObject({
          code: "Conflict",
          retryable: false,
        });
        expect(keys).toEqual(["same-public-key"]);
      }
    }
  );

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
      durationMs: expect.any(Number),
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
