/**
 * A local `budget.threshold` webhook receiver: checks `sbox-signature`,
 * dedupes on the event id, and keeps the verified events so the demo can
 * print them.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { seenIds, verifySignature } from "./verify.js";

/** Budget events are small; refuse anything bigger before reading it all. */
const MAX_BODY_BYTES = 64 * 1024;

export interface WebhookEvent {
  id: string;
  type: string;
  created: string;
  data: Record<string, string | number | null>;
}

export interface Receiver {
  url: string;
  /** Deliveries that passed signature verification and dedupe. */
  events: WebhookEvent[];
  /** Deliveries refused (bad/stale signature, bad JSON, too big). */
  rejected: number;
  close(): Promise<void>;
}

export const startReceiver = async (secret: string): Promise<Receiver> => {
  const events: WebhookEvent[] = [];
  const alreadySeen = seenIds();
  let rejected = 0;

  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk as Buffer);
    }
    // Verify the raw bytes, before parsing.
    const body = Buffer.concat(chunks).toString("utf-8");
    const header = String(req.headers["sbox-signature"] ?? "");
    if (!verifySignature(body, header, secret)) {
      rejected += 1;
      res.writeHead(400).end();
      return;
    }
    let event: WebhookEvent;
    try {
      event = JSON.parse(body) as WebhookEvent;
    } catch {
      rejected += 1;
      res.writeHead(400).end();
      return;
    }
    // Deliveries are at-least-once: process each event id once.
    if (alreadySeen(event.id)) {
      res.writeHead(204).end();
      return;
    }
    events.push(event);
    res.writeHead(204).end();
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
    events,
    get rejected() {
      return rejected;
    },
    url: `http://127.0.0.1:${port}`,
  };
};
