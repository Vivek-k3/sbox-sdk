/** Real published SDK transport probes, with no cloud calls or credentials. */
import { createServer } from "node:http";

import { describe, expect, it } from "vitest";

import type { CallContext } from "../adapter/index.js";
import { baseten, mapBasetenError } from "./index.js";

const supportedNode = Number(process.versions.node.split(".")[0]) >= 22;
// Never import the optional SDK on the core's Node 20 CI leg.
describe.skipIf(!supportedNode)("Baseten 0.5.0 real SDK", () => {
  const model = (name: string, labels: Record<string, string> = {}) => ({
    name,
    url: "https://runtime.example",
    status: "DEPLOYED",
    created_at: "2026-12-01T00:00:00Z",
    envs: [],
    labels,
    ports: [],
    volumes: [],
    memory: 4096,
  });
  it("sends create/delete and token auth, paginates beyond filtered pages, and streams native NDJSON", async () => {
    const calls: {
      url: URL;
      method: string;
      headers: Headers;
      body: unknown;
    }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const json = req.headers
        .get("content-type")
        ?.includes("application/json");
      const body = json ? await req.json() : undefined;
      calls.push({ url, method: req.method, headers: req.headers, body });
      if (url.pathname === "/v1/token")
        return Response.json({
          token: "sandbox-access-token",
          expires_at: "2099-01-01T00:00:00Z",
        });
      if (url.pathname === "/v1/sandboxes/instances" && req.method === "POST")
        return Response.json(model("probe"), { status: 201 });
      if (url.pathname === "/v1/sandboxes/instances" && req.method === "GET")
        return Response.json(
          url.searchParams.has("cursor")
            ? {
                items: [model("second", { keep: "yes" })],
                pagination: { has_more: false },
              }
            : {
                items: [model("first", { keep: "no" })],
                pagination: { has_more: true, cursor: "page-two" },
              }
        );
      if (url.pathname === "/v1/sandboxes/instances/probe")
        return Response.json(
          {
            ...model("probe"),
            status: req.method === "DELETE" ? "DELETING" : "DEPLOYED",
          },
          { status: req.method === "DELETE" ? 202 : 200 }
        );
      if (url.pathname.startsWith("/process/"))
        return Response.json({
          pid: "123",
          name: decodeURIComponent(url.pathname.split("/").at(-1) ?? ""),
          command: "echo",
          status: "running",
          exitCode: 0,
          stdout: "",
          stderr: "",
          logs: "",
          workingDir: "/tmp",
          startedAt: "2026-12-01T00:00:00Z",
        });
      if (url.pathname === "/process" && req.method === "POST") {
        return new Response(
          [
            { type: "stdout", data: "part" },
            { type: "stderr", data: "error" },
            {
              type: "result",
              data: JSON.stringify({
                pid: "123",
                name: "proc",
                command: "echo",
                status: "failed",
                exitCode: 7,
                stdout: "part",
                stderr: "error",
                logs: "parterror",
                workingDir: "/tmp",
                startedAt: "2026-12-01T00:00:00Z",
                completedAt: "2026-12-01T00:00:01Z",
              }),
            },
          ]
            .map((e) => `${JSON.stringify(e)}\n`)
            .join(""),
          { headers: { "content-type": "application/x-ndjson" } }
        );
      }
      throw new Error(`Unexpected SDK request ${req.method} ${url}`);
    };
    const ctx: CallContext = {
      attempt: 1,
      fetch: fetcher,
      idempotencyKey: "probe",
    };
    const p = baseten({
      apiKey: "test-key",
      teamId: "team-id",
      baseUrl: "https://management.example",
    });
    const h = await p.create(
      {
        name: "probe",
        env: { X: "y" },
        lifecycle: { maxAgeMs: 5000 },
        volumes: [{ id: "v", mountPath: "/data" }],
      },
      ctx
    );
    const create = calls.find(
      (c) => c.method === "POST" && c.url.pathname === "/v1/sandboxes/instances"
    );
    expect(create?.body).toMatchObject({
      name: "probe",
      envs: [{ name: "X", value: "y", secret: false }],
      lifecycle: {
        expiration_policies: [
          { type: "TTL_MAX_AGE", value: "5000ms", action: "DELETE" },
        ],
      },
      volumes: [{ name: "v", mount_path: "/data" }],
    });
    expect(create?.url.searchParams.get("team_id")).toBe("team-id");
    expect(create?.headers.get("authorization")).toBe(
      "Bearer sandbox-access-token"
    );
    const found = [];
    for await (const entry of p.list!(
      { metadata: { keep: "yes" }, limit: 1 },
      ctx
    ))
      found.push(entry.id);
    expect(found).toEqual(["second"]);
    expect(
      calls.some((c) => c.url.searchParams.get("cursor") === "page-two")
    ).toBe(true);
    const events = [];
    for await (const e of h.exec(
      "printf part",
      { cwd: "/tmp", env: { A: "B" }, timeoutMs: 1001 },
      ctx
    ))
      events.push(e);
    expect(events).toEqual([
      { type: "stdout", data: "part" },
      { type: "stderr", data: "error" },
      { type: "exit", exitCode: 7 },
    ]);
    const exec = calls.find(
      (c) => c.url.pathname === "/process" && c.method === "POST"
    );
    expect(exec?.body).toMatchObject({
      workingDir: "/tmp",
      env: { A: "B" },
      timeout: 2,
      waitForCompletion: true,
      stdin: true,
    });
    expect(exec?.headers.get("accept")).toBe("application/x-ndjson");
    await h.destroy(ctx);
    expect(
      calls.some(
        (c) =>
          c.method === "DELETE" &&
          c.url.pathname === "/v1/sandboxes/instances/probe"
      )
    ).toBe(true);
  });
  it("uses binary multipart upload and octet-stream download", async () => {
    const native = await import("@basetenlabs/sandbox");
    const content = new Uint8Array([0, 255, 128, 10]);
    let stored = new Uint8Array();
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      expect(req.headers.get("authorization")).toBe("Bearer token");
      if (req.method === "PUT") {
        const form = await req.formData();
        expect(form.get("path")).toBe("/tmp/bin");
        const file = form.get("file");
        if (!(file instanceof Blob))
          throw new Error("expected binary multipart file");
        stored = new Uint8Array(await file.arrayBuffer());
        return Response.json({});
      }
      expect(req.headers.get("accept")).toBe("application/octet-stream");
      return new Response(stored, {
        headers: { "content-type": "application/octet-stream" },
      });
    };
    const c = new native.SandboxClient({
      apiKey: "",
      tokenProvider: async () => "token",
      fetch: fetcher,
    });
    const sb = c.sandboxFromUrl({ url: "https://runtime.example" });
    await sb.fs.writeBytes({ path: "/tmp/bin", content });
    expect(await sb.fs.readBytes({ path: "/tmp/bin" })).toEqual(content);
  });
  it.each([401, 403, 404, 409, 429])(
    "normalizes actual SDK HTTP %s",
    async (status) => {
      const p = baseten({ apiKey: "test" });
      const fetcher: typeof fetch = async () =>
        Response.json({ error: "denied" }, { status });
      try {
        await p.verify!({ attempt: 1, fetch: fetcher });
        throw new Error("should fail");
      } catch (error) {
        expect(mapBasetenError(error)?.code).toBe(
          {
            401: "Unauthorized",
            403: "Unauthorized",
            404: "NotFound",
            409: "Conflict",
            429: "QuotaExceeded",
          }[status]
        );
      }
    }
  );
  it("uses default fetch against a local HTTP server", async () => {
    const sdk = await import("@basetenlabs/sandbox");
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ items: [], pagination: { has_more: false } }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing address");
      const c = new sdk.SandboxClient({
        apiKey: "",
        baseUrlOverride: `http://127.0.0.1:${address.port}`,
        nodeUndici: false,
      });
      expect(await c.list({ pageSize: 1 }).next()).toEqual({
        value: undefined,
        done: true,
      });
      if (Number(process.versions.node.split(".")[0]) >= 26) {
        const accelerated = new sdk.SandboxClient({
          apiKey: "",
          baseUrlOverride: `http://127.0.0.1:${address.port}`,
          nodeUndici: true,
        });
        expect(await accelerated.list({ pageSize: 1 }).next()).toEqual({
          value: undefined,
          done: true,
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => {
          if (e) reject(e);
          else resolve();
        })
      );
    }
  });
  it("round-trips a 6 MiB binary through the real SDK multipart API", async () => {
    const sdk = await import("@basetenlabs/sandbox");
    const content = Uint8Array.from(
      { length: 6 * 1024 * 1024 },
      (_, i) => i % 256
    );
    const parts = new Map<number, Uint8Array>();
    let completed = false;
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname.startsWith("/filesystem-multipart/initiate/"))
        return Response.json({ uploadId: "upload" });
      if (url.pathname === "/filesystem-multipart/upload/part") {
        const part = Number(url.searchParams.get("partNumber"));
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof Blob)) throw new Error("missing part file");
        parts.set(part, new Uint8Array(await file.arrayBuffer()));
        return Response.json({ etag: `etag-${part}` });
      }
      if (url.pathname === "/filesystem-multipart/upload/complete") {
        expect(await req.json()).toEqual({
          parts: [
            { partNumber: 1, etag: "etag-1" },
            { partNumber: 2, etag: "etag-2" },
          ],
        });
        completed = true;
        return Response.json({});
      }
      if (url.pathname.startsWith("/filesystem/")) {
        expect(completed).toBe(true);
        return new Response(new Blob([checkedPart(1), checkedPart(2)]), {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      throw new Error(`unexpected multipart request ${req.method} ${url}`);
    };
    function checkedPart(n: number): Uint8Array<ArrayBuffer> {
      const part = parts.get(n);
      if (!part) throw new Error("missing uploaded part");
      return new Uint8Array(part);
    }
    const sb = new sdk.SandboxClient({
      apiKey: "",
      fetch: fetcher,
    }).sandboxFromUrl({ url: "https://runtime.example" });
    await sb.fs.writeBytes({ path: "/tmp/large.bin", content });
    const downloaded = await sb.fs.readBytes({ path: "/tmp/large.bin" });
    expect(Buffer.from(downloaded).equals(Buffer.from(content))).toBe(true);
  });
  it("maps native file-watch NDJSON and rejects truncated process streams", async () => {
    const sdk = await import("@basetenlabs/sandbox");
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname.startsWith("/watch/filesystem/")) {
        expect(decodeURIComponent(url.pathname)).toBe(
          "/watch/filesystem//tmp/**"
        );
        return new Response(
          `${JSON.stringify({ op: "CREATE|WRITE", path: "/tmp", name: "new" })}\n`
        );
      }
      return new Response(
        `${JSON.stringify({ type: "stdout", data: "partial" })}\n`
      );
    };
    const sb = new sdk.SandboxClient({
      apiKey: "",
      fetch: fetcher,
    }).sandboxFromUrl({ url: "https://runtime.example" });
    const events = [];
    for await (const e of sb.fs.watch({ path: "/tmp", recursive: true }))
      events.push(e);
    expect(events).toEqual([{ ops: ["CREATE", "WRITE"], path: "/tmp/new" }]);
    await expect(
      (async () => {
        for await (const _event of sb.process.execStream({ command: "x" })) {
          /* drain until unexpected EOF */
        }
      })()
    ).rejects.toThrow("ended before reporting");
  });
});
