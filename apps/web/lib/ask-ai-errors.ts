/**
 * Friendly, stable error contract between `/api/chat` and the Ask AI panel.
 *
 * The server never sends a raw provider or runtime error to the browser. Every
 * failure is reduced to one of a few codes, and the browser maps a code to a
 * fixed sentence. This file has no server-only imports so both sides can use it.
 */

export const ASK_AI_ERROR_CODES = [
  "bad_request",
  "busy",
  "rate_limited",
  "too_large",
  "unavailable",
] as const;

export type AskAiErrorCode = (typeof ASK_AI_ERROR_CODES)[number];

export const ASK_AI_ERROR_MESSAGES: Record<AskAiErrorCode, string> = {
  bad_request:
    "Ask AI couldn't read that question. Rephrase it and try again, or search the docs.",
  busy: "Ask AI is busy right now. Search the docs or try again later.",
  rate_limited:
    "You've asked a lot of questions in a short time. Search the docs, or try again in a few minutes.",
  too_large: "That question is too long for Ask AI. Shorten it and try again.",
  unavailable:
    "Ask AI isn't available right now. Search the docs or try again later.",
};

const isErrorCode = (value: unknown): value is AskAiErrorCode =>
  typeof value === "string" &&
  (ASK_AI_ERROR_CODES as readonly string[]).includes(value);

/** The wire format: a small JSON document, safe to show as `Error.message`. */
export const serializeAskAiError = (code: AskAiErrorCode): string =>
  JSON.stringify({ code, message: ASK_AI_ERROR_MESSAGES[code] });

/** Build an HTTP error response in the Ask AI wire format. */
export const askAiErrorResponse = (
  code: AskAiErrorCode,
  status: number,
  headers: Record<string, string> = {}
): Response =>
  new Response(serializeAskAiError(code), {
    headers: { ...headers, "Content-Type": "application/json" },
    status,
  });

/**
 * Turn whatever the chat client surfaced as `error.message` into something safe
 * to show. Anything that is not one of our own codes (a network failure, an
 * HTML error page, a stale deploy) becomes the generic "unavailable" message.
 */
export const parseAskAiError = (
  raw: string | undefined
): { code: AskAiErrorCode; message: string } => {
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      const code =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { code?: unknown }).code
          : undefined;
      if (isErrorCode(code)) {
        return { code, message: ASK_AI_ERROR_MESSAGES[code] };
      }
    } catch {
      // Not JSON: fall through to the generic message.
    }
  }
  return { code: "unavailable", message: ASK_AI_ERROR_MESSAGES.unavailable };
};

// --- Upstream (OpenRouter / model) error classification ------------------------

/**
 * Words providers use for "you are out of free requests, credits or quota", for
 * when the status code alone is not enough (OpenRouter sometimes wraps an
 * upstream 429 inside a 200 or a 502 body).
 */
const CAPACITY_PATTERN =
  /rate.?limit|quota|credit|too many requests|free-models-per-day|limit exceeded|exceeded.{0,40}limit|resource.?exhausted|\b(?:402|429)\b/iu;

/** Statuses that always mean "out of capacity or money", not "we broke". */
const CAPACITY_STATUSES = new Set([402, 429]);

const MAX_DEPTH = 4;

const asNumber = (value: unknown): number | undefined => {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string" && /^\d{3}$/u.test(value)) {
    return Number(value);
  }
  return undefined;
};

const collectText = (value: unknown): string => {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
};

const isCapacityError = (error: unknown, depth = 0): boolean => {
  if (depth > MAX_DEPTH || error === null || error === undefined) {
    return false;
  }
  if (typeof error === "string") {
    return CAPACITY_PATTERN.test(error);
  }
  if (typeof error !== "object") {
    return false;
  }

  const err = error as Record<string, unknown>;
  const data = err.data as { error?: { code?: unknown } } | undefined;
  const statuses = [err.statusCode, err.status, err.code, data?.error?.code]
    .map(asNumber)
    .filter((n): n is number => n !== undefined);

  if (statuses.some((status) => CAPACITY_STATUSES.has(status))) {
    return true;
  }

  if (
    CAPACITY_PATTERN.test(
      `${collectText(err.message)} ${collectText(err.responseBody)} ${collectText(err.data)}`
    )
  ) {
    return true;
  }

  const nested: unknown[] = [err.lastError, err.cause];
  if (Array.isArray(err.errors)) {
    nested.push(...err.errors);
  }
  return nested.some((inner) => isCapacityError(inner, depth + 1));
};

/**
 * Decide which friendly message an upstream model failure maps to:
 * `busy` for rate-limit, quota and credit errors, `unavailable` for the rest.
 * Never returns the original message.
 */
export const classifyUpstreamError = (error: unknown): AskAiErrorCode =>
  isCapacityError(error) ? "busy" : "unavailable";
