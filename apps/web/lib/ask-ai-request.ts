/**
 * Bounded parsing of an Ask AI request body.
 *
 * The browser sends the whole conversation each turn, including the `search`
 * tool results (up to tens of KB each). We never forward that to the model:
 * only recent plain text is kept, system messages from the client are dropped,
 * and every size is capped, so one request cannot be expensive however it is
 * crafted.
 */
import type { UIMessage } from "ai";

import {
  MAX_BODY_BYTES,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_MESSAGE_CHARS,
  MAX_INPUT_CHARS,
} from "./ask-ai-config";
import type { AskAiErrorCode } from "./ask-ai-errors";

export type ParsedAskAiBody =
  | { ok: true; messages: UIMessage[]; traceId: string }
  | { ok: false; code: AskAiErrorCode };

/** Read the body as text, giving up as soon as it passes `maxBytes`. */
export const readBodyLimited = async (
  req: Request,
  maxBytes: number
): Promise<string | null> => {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }
  if (!req.body) {
    return "";
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks as BlobPart[]).text();
};

/**
 * Client side: reduce the chat history to what the server will actually use
 * (recent plain-text turns), so requests stay a few KB instead of re-uploading
 * every `search` tool result on every turn.
 */
export const slimMessagesForRequest = (messages: UIMessage[]): UIMessage[] =>
  messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-MAX_HISTORY_MESSAGES * 2)
    .map((m) => ({
      id: m.id,
      parts: m.parts.filter((part) => part.type === "text"),
      role: m.role,
    }));

const TRACE_ID_PATTERN = /^[\w-]{1,64}$/u;

const textOf = (message: Record<string, unknown>): string => {
  if (!Array.isArray(message.parts)) {
    return "";
  }
  return message.parts
    .map((part: unknown) => {
      const p = part as { type?: unknown; text?: unknown } | null;
      return p?.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .join("");
};

/**
 * Walk the messages newest to oldest, keeping user/assistant turns that have
 * text, up to `MAX_HISTORY_MESSAGES`. Oldest-first order is restored at the end.
 */
const collectMessages = (
  raw: unknown[]
): { ok: true; kept: UIMessage[] } | { ok: false; code: AskAiErrorCode } => {
  const kept: UIMessage[] = [];
  let i = raw.length - 1;
  for (; i >= 0 && kept.length < MAX_HISTORY_MESSAGES; i -= 1) {
    const message = raw[i] as Record<string, unknown> | null;
    if (!message || typeof message !== "object") {
      return { code: "bad_request", ok: false };
    }
    const { role } = message;
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const content = textOf(message).trim();
    const isLatest = kept.length === 0;
    if (isLatest && (role !== "user" || content.length === 0)) {
      return { code: "bad_request", ok: false };
    }
    if (content.length === 0) {
      continue;
    }
    if (isLatest && content.length > MAX_INPUT_CHARS) {
      return { code: "too_large", ok: false };
    }
    kept.push({
      id: typeof message.id === "string" ? message.id.slice(0, 64) : `m${i}`,
      parts: [
        {
          text: isLatest
            ? content
            : content.slice(0, MAX_HISTORY_MESSAGE_CHARS),
          type: "text",
        },
      ],
      role,
    });
  }
  return { kept: kept.toReversed(), ok: true };
};

/**
 * Validate and reduce a request body to the messages we are willing to send.
 * Returns an error code, never throws.
 */
export const parseAskAiBody = async (
  req: Request,
  maxBytes = MAX_BODY_BYTES
): Promise<ParsedAskAiBody> => {
  const text = await readBodyLimited(req, maxBytes);
  if (text === null) {
    return { code: "too_large", ok: false };
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { code: "bad_request", ok: false };
  }

  const { messages: raw, trace_id: traceIdRaw } = (body ?? {}) as {
    messages?: unknown;
    trace_id?: unknown;
  };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { code: "bad_request", ok: false };
  }

  const collected = collectMessages(raw);
  if (!collected.ok) {
    return collected;
  }
  const { kept } = collected;

  // The model should see a conversation that starts with the user.
  while (kept.length > 0 && kept[0].role !== "user") {
    kept.shift();
  }
  if (kept.length === 0) {
    return { code: "bad_request", ok: false };
  }

  const traceId =
    typeof traceIdRaw === "string" && TRACE_ID_PATTERN.test(traceIdRaw)
      ? traceIdRaw
      : crypto.randomUUID();

  return { messages: kept, ok: true, traceId };
};
