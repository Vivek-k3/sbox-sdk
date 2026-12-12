/**
 * Canary for `e2b({ proxy })`. Unlike `e2b.test.ts` this does NOT mock the SDK:
 * the real `e2b` / `@e2b/code-interpreter` run against a local fake API and
 * envd, reachable only through a local `CONNECT` proxy (their hostnames are
 * `.invalid`, so a request that skips the proxy fails DNS). It pins which
 * calls honour `proxy`, so an SDK upgrade that changes that fails here
 * instead of silently changing what the docs promise. Everything stays on
 * 127.0.0.1.
 */
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createSandboxClient } from "../internal/client.js";
import { e2b, e2bProxyUnsupported } from "./index.js";

const unsupported = e2bProxyUnsupported({ node: process.versions.node });

const API_HOST = "api.control.invalid";
const ENVD_HOST = "envd.sbx.invalid";

/** Requests the fake origin served, as `METHOD host/path`. */
let served: string[] = [];
/** `host:port` targets the proxy was asked to tunnel to. */
let tunnels: string[] = [];

let origin: http.Server;
let proxy: http.Server;
let proxyUrl: string;

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port)
    );
  });
}

describe.skipIf(unsupported !== undefined)(
  "e2b adapter: proxy (real SDK)",
  () => {
    beforeAll(async () => {
      origin = http.createServer((req, res) => {
        served.push(`${req.method} ${req.headers.host}${req.url}`);
        req.resume();
        req.on("end", () => {
          const json = (body: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          };
          const url = req.url ?? "";
          if (url.endsWith("/connect")) {
            return json({
              clientID: "c",
              domain: "sbx.invalid",
              envdAccessToken: "tok",
              envdVersion: "0.2.4",
              sandboxID: "sbx1",
              templateID: "t",
            });
          }
          if (url.includes("filesystem.Filesystem/ListDir")) {
            return json({ entries: [] });
          }
          if (url.startsWith("/files")) {
            res.writeHead(200, { "content-type": "text/plain" });
            return res.end("hello");
          }
          return json([]);
        });
      });
      const originPort = await listen(origin);

      proxy = http.createServer((_req, res) => {
        res.writeHead(405).end();
      });
      proxy.on("connect", (req, client, head) => {
        tunnels.push(req.url ?? "");
        // Whatever host was asked for, tunnel to the fake origin.
        const up = net.connect(originPort, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          up.write(head);
          up.pipe(client);
          client.pipe(up);
        });
        up.on("error", () => client.destroy());
        client.on("error", () => up.destroy());
      });
      proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
    });

    afterAll(() => {
      proxy.closeAllConnections();
      origin.closeAllConnections();
      proxy.close();
      origin.close();
    });

    beforeEach(() => {
      served = [];
      tunnels = [];
      // The SDK reads these when it builds a connection config.
      vi.stubEnv("E2B_API_URL", `http://${API_HOST}`);
      vi.stubEnv("E2B_SANDBOX_URL", `http://${ENVD_HOST}`);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    const make = () =>
      createSandboxClient({
        provider: e2b({ apiKey: "k", proxy: proxyUrl, requestTimeoutMs: 5000 }),
        telemetry: false,
      });

    const hosts = () => new Set(tunnels.map((t) => t.split(":")[0]));

    it("sends control-plane calls through the proxy", async () => {
      const client = make();
      expect(await client.verify()).toMatchObject({ ok: true }); // Sandbox.list
      await client.connect("sbx1"); // Sandbox.connect
      for await (const _ of client.templates.list()) {
        // Template.list
      }
      for await (const _ of client.volumes.list()) {
        // Volume.list
      }
      expect(hosts()).toEqual(new Set([API_HOST]));
      const paths = served.map((s) => s.split(" ")[1]);
      expect(paths.some((p) => p?.includes("/v2/sandboxes"))).toBe(true);
      expect(paths.some((p) => p?.includes("templates"))).toBe(true);
      expect(paths.some((p) => p?.includes("volumes"))).toBe(true);
    });

    it("sends envd (sandbox) calls through the proxy", async () => {
      const client = make();
      const sb = await client.connect("sbx1");
      tunnels = [];
      served = [];
      await sb.files.list("/"); // envd RPC
      await sb.files.read("/a"); // envd HTTP
      expect(hosts()).toEqual(new Set([ENVD_HOST]));
      expect(
        served.some((s) => s.includes("filesystem.Filesystem/ListDir"))
      ).toBe(true);
      expect(served.some((s) => s.includes("/files"))).toBe(true);
    });

    it("does not proxy code-interpreter calls (global fetch)", async () => {
      const client = make();
      const sb = await client.connect("sbx1");
      const globalCalls: string[] = [];
      vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
        globalCalls.push(String(input instanceof Request ? input.url : input));
        return Promise.reject(new Error("blocked by test"));
      });
      tunnels = [];
      await expect(sb.code.runCode("1 + 1")).rejects.toThrow();
      // The Jupyter call went to the global fetch, not through the proxy.
      expect(globalCalls).toHaveLength(1);
      expect(globalCalls[0]).toContain("/execute");
      expect(tunnels).toEqual([]);
    });

    it("goes direct without the option (control: hosts don't resolve)", async () => {
      const client = createSandboxClient({
        provider: e2b({ apiKey: "k", requestTimeoutMs: 5000 }),
        telemetry: false,
      });
      // `verify()` reports failure as a result instead of throwing.
      expect(await client.verify()).toMatchObject({ ok: false });
      expect(tunnels).toEqual([]);
      expect(served).toEqual([]);
    });
  }
);
