/**
 * The example's in-process gateway: the SDK's own `createGatewayHandler`
 * over a real loopback HTTP server, in front of the in-memory provider.
 * `resolve` checks the API key and enforces the per-customer monthly cap on
 * creates only — a cap refuses new sandboxes, never running ones.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { SandboxError } from "sbox-sdk";
import type { SandboxProvider } from "sbox-sdk";
import { createGatewayHandler } from "sbox-sdk/cloud/server";
import { memory } from "sbox-sdk/memory";

import type { Budgets } from "./budget.js";

/** Hop-by-hop / framing headers a Request init should not copy. */
const SKIP_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
]);

const toRequest = (req: IncomingMessage): Request => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (SKIP_HEADERS.has(name)) {
      continue;
    }
    headers.set(name, Array.isArray(value) ? value.join(", ") : (value ?? ""));
  }
  const init: RequestInit & { duplex?: "half" } = {
    headers,
    method: req.method ?? "GET",
  };
  if (req.method !== "GET" && req.method !== "HEAD") {
    init.body = Readable.toWeb(req) as ReadableStream;
    init.duplex = "half";
  }
  // Only the path matters to the handler; the host is a placeholder.
  return new Request(`http://gateway${req.url ?? "/"}`, init);
};

const sendResponse = async (
  res: ServerResponse,
  response: Response
): Promise<void> => {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) {
    res.end();
    return;
  }
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    res.write(chunk);
  }
  res.end();
};

/**
 * sbox cloud tags QuotaExceeded refusals with `reason: "budget"` in the JSON
 * body. This sbox-sdk version does not carry `reason` over the wire yet (it
 * is being added to the protocol), so the sim stamps it onto error bodies
 * itself — the wire then matches the hosted shape exactly.
 */
const withBudgetReason =
  (
    handler: (req: Request) => Promise<Response>
  ): ((req: Request) => Promise<Response>) =>
  async (req) => {
    const res = await handler(req);
    if (res.status !== 429) {
      return res;
    }
    let body: { error?: Record<string, unknown> };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      return res;
    }
    const { error } = body;
    if (
      error?.code === "QuotaExceeded" &&
      error.retryable === false &&
      !("reason" in error)
    ) {
      error.reason = "budget";
    }
    return Response.json(body, { status: res.status });
  };

export interface GatewayOptions {
  apiKey: string;
  budgets: Budgets;
  provider?: SandboxProvider;
}

export interface Gateway {
  url: string;
  close(): Promise<void>;
}

export const startGateway = async (opts: GatewayOptions): Promise<Gateway> => {
  const provider = opts.provider ?? memory();
  const handler = withBudgetReason(
    createGatewayHandler({
      onEvent: (event) => {
        opts.budgets.record(event);
      },
      resolve: (req, { customerId }) => {
        if (req.headers.get("authorization") !== `Bearer ${opts.apiKey}`) {
          throw new SandboxError("Unauthorized", "bad api key", {
            provider: "gateway",
          });
        }
        const isCreate =
          req.method === "POST" &&
          new URL(req.url).pathname === "/v1/sandboxes";
        if (isCreate && customerId) {
          // Refuse the create when this end customer is at its monthly cap.
          opts.budgets.enforceCreate(customerId);
        } else {
          opts.budgets.tick();
        }
        return provider;
      },
    })
  );

  const server: Server = createServer(async (req, res) => {
    try {
      const response = await handler(toRequest(req));
      await sendResponse(res, response);
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return {
    close: async () => {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    },
    url: `http://127.0.0.1:${port}`,
  };
};
