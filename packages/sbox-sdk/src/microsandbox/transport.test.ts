import { createServer } from "node:http";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSandboxClient } from "../index.js";
import { microsandboxCloud } from "./index.js";

// The real SDK's engine floor is higher than sbox-sdk's. The MiniShell fake
// tests above remain unconditional on Node 20.10; never import this SDK there.
const supported = Number(process.versions.node.split(".")[0]) >= 22;

describe.runIf(supported)("real Microsandbox SDK over loopback HTTP", () => {
  const requests: {
    method: string;
    url: string;
    auth: string | undefined;
    body: string;
  }[] = [];
  let status = 200;
  let base = "";
  let state = "running";
  const record = (name: string, id: string) => ({
    id,
    name,
    slug: name,
    org_id: "00000000-0000-0000-0000-000000000001",
    status: state,
    ephemeral: false,
    created_at: "2026-12-01T00:00:00Z",
    spec: {
      image: "alpine:3.22",
      resources: { vcpus: 1, memory_mib: 512 },
      runtime: {},
      env: [],
      labels: { team: "transport" },
      rlimits: [],
      lifecycle: { ephemeral: false },
      mounts: [],
      network: {
        enabled: true,
        ports: [],
        trust_host_cas: false,
        secret_violation_action: "block-and-log",
        secrets: [],
      },
    },
  });
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) {
      body += String(part);
    }
    requests.push({
      method: request.method ?? "",
      url: request.url ?? "",
      auth: request.headers.authorization,
      body,
    });
    response.setHeader("content-type", "application/json");
    if (status !== 200) {
      response.writeHead(status);
      response.end(
        JSON.stringify({
          error: { code: "failure", message: `HTTP ${status}`, details: null },
        })
      );
      return;
    }
    const url = new URL(request.url ?? "/", base);
    if (url.pathname === "/v1/sandboxes") {
      const next = url.searchParams.get("cursor");
      response.end(
        JSON.stringify({
          data: [
            next
              ? record("second", "00000000-0000-0000-0000-000000000003")
              : record("first", "00000000-0000-0000-0000-000000000002"),
          ],
          has_more: !next,
          next_cursor: next ? null : "page-two",
        })
      );
    } else {
      const second =
        url.pathname.includes("second") ||
        url.pathname.includes("00000000-0000-0000-0000-000000000003");
      response.end(
        JSON.stringify(
          second
            ? record("second", "00000000-0000-0000-0000-000000000003")
            : record("first", "00000000-0000-0000-0000-000000000002")
        )
      );
    }
  });
  beforeAll(async () => {
    // The full 0.8.3 package omitted its platform optional dependencies. The
    // lean remote distribution supplies the same real, version-checked native
    // remote binding, without installing/booting a VM.
    await import("@microsandbox/remote");
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("No loopback address");
    }
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      })
    );
  });

  it("verify sends authenticated GET with limit 1 and never creates", async () => {
    requests.length = 0;
    const client = createSandboxClient({
      provider: microsandboxCloud({ apiKey: "msb_fake", apiUrl: base }),
      telemetry: false,
      retry: { retries: 0 },
    });
    expect(await client.verify()).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "GET",
      auth: "Bearer msb_fake",
    });
    expect(new URL(requests[0]!.url, base).searchParams.get("limit")).toBe("1");
  });

  it("follows real SDK cursors and reads config and live status", async () => {
    requests.length = 0;
    const client = createSandboxClient({
      provider: microsandboxCloud({ apiKey: "msb_fake", apiUrl: base }),
      telemetry: false,
    });
    const listed = [];
    for await (const info of client.list({ metadata: { team: "transport" } })) {
      listed.push(info);
    }
    expect(listed.map((s) => s.name)).toEqual(["first", "second"]);
    expect(listed[0]).toMatchObject({
      state: "running",
      metadata: { team: "transport" },
    });
    expect(
      requests.some(
        (r) => new URL(r.url, base).searchParams.get("cursor") === "page-two"
      )
    ).toBe(true);
    const sandbox = await client.connect("first");
    state = "stopped";
    expect((await sandbox.getInfo()).state).toBe("stopped");
    state = "running";
  });

  it.each([
    ["created", "creating"],
    ["starting", "creating"],
    ["running", "running"],
    ["stopping", "suspending"],
    ["stopped", "stopped"],
    ["failed", "error"],
    ["temporarily_unavailable", "paused"],
    ["recovery_decision_required", "paused"],
  ])(
    "maps cloud wire state %s through the SDK to %s",
    async (wire, expected) => {
      state = wire;
      try {
        const client = createSandboxClient({
          provider: microsandboxCloud({ apiKey: "msb_fake", apiUrl: base }),
          telemetry: false,
        });
        const sandbox = await client.connect("first");
        expect((await sandbox.getInfo()).state).toBe(expected);
      } finally {
        state = "running";
      }
    }
  );

  it.each([401, 403, 404, 409, 429, 504])(
    "normalizes the real SDK's HTTP %s errors",
    async (httpStatus) => {
      status = httpStatus;
      try {
        const client = createSandboxClient({
          provider: microsandboxCloud({ apiKey: "msb_fake", apiUrl: base }),
          telemetry: false,
          retry: { retries: 0 },
        });
        const result = await client.verify();
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(
            {
              401: "Unauthorized",
              403: "Unauthorized",
              404: "NotFound",
              409: "Conflict",
              429: "QuotaExceeded",
              504: "Timeout",
            }[httpStatus]
          );
          expect(result.error.status).toBe(httpStatus);
        }
      } finally {
        status = 200;
      }
    }
  );
});
