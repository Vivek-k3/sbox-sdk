/**
 * Everything that must be true before `/api/chat` is allowed to call the model.
 *
 * Order matters and is cheapest first, so abuse never reaches the model call:
 * 1. declared body size, 2. per-IP per-minute, 3. per-IP per-day, 4. bounded body
 * parse and validation, 5. the global daily cap (paid models always have one).
 * The global cap is last so a malformed or oversized request never spends it.
 */
import type { UIMessage } from "ai";

import type { AskAiConfig } from "./ask-ai-config";
import { DAY_SECONDS, MAX_BODY_BYTES } from "./ask-ai-config";
import { askAiErrorResponse } from "./ask-ai-errors";
import type { AskAiErrorCode } from "./ask-ai-errors";
import { parseAskAiBody } from "./ask-ai-request";
import { createRateLimiter } from "./rate-limit";
import type { RateLimiter, RateLimitResult } from "./rate-limit";

export interface AskAiLimiters {
  minute: RateLimiter;
  day: RateLimiter;
  /** `null` when there is no global cap (free model, `ASK_AI_DAILY_CAP` unset). */
  global: RateLimiter | null;
}

export const createAskAiLimiters = (
  config: AskAiConfig,
  env: Record<string, string | undefined> = process.env
): AskAiLimiters => ({
  day: createRateLimiter({
    algorithm: "fixed",
    max: config.perIpDaily.max,
    prefix: "sbox-ai-day",
    windowSeconds: DAY_SECONDS,
  }),
  global:
    config.dailyCap === null
      ? null
      : createRateLimiter({
          algorithm: "fixed",
          // A paid model must not become uncapped because Redis hiccuped, hung
          // or was never configured. Memory only with an explicit opt-in.
          allowMemory: env.ASK_AI_ALLOW_MEMORY_CAP === "1",
          failClosed: !config.free,
          max: config.dailyCap,
          prefix: "sbox-ai-global",
          requireShared: !config.free,
          windowSeconds: DAY_SECONDS,
        }),
  minute: createRateLimiter({
    max: config.perMinute.max,
    prefix: "sbox-ai",
    windowSeconds: config.perMinute.windowSeconds,
  }),
});

export type GuardReason =
  | "body_too_large"
  | "bad_request"
  | "per_minute"
  | "per_day"
  | "global_cap"
  | "store_unavailable";

export type GuardResult =
  | { ok: true; messages: UIMessage[]; traceId: string }
  | {
      ok: false;
      reason: GuardReason;
      response: Response;
      retryAfterSeconds?: number;
    };

const retryAfter = (result: RateLimitResult, now: number): number =>
  Math.max(1, Math.ceil((result.reset - now) / 1000));

const limited = (
  reason: GuardReason,
  code: AskAiErrorCode,
  status: number,
  result: RateLimitResult
): GuardResult => {
  const seconds = retryAfter(result, Date.now());
  return {
    ok: false,
    reason,
    response: askAiErrorResponse(code, status, {
      "Retry-After": String(seconds),
      "X-RateLimit-Limit": String(result.limit),
      "X-RateLimit-Remaining": String(result.remaining),
      "X-RateLimit-Reset": String(result.reset),
    }),
    retryAfterSeconds: seconds,
  };
};

const rejected = (
  reason: GuardReason,
  code: AskAiErrorCode,
  status: number
): GuardResult => ({
  ok: false,
  reason,
  response: askAiErrorResponse(code, status),
});

export const guardAskAiRequest = async (
  req: Request,
  {
    clientId,
    limiters,
  }: {
    clientId: string;
    limiters: AskAiLimiters;
  }
): Promise<GuardResult> => {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return rejected("body_too_large", "too_large", 413);
  }

  const minute = await limiters.minute.limit(clientId);
  if (!minute.success) {
    return limited("per_minute", "rate_limited", 429, minute);
  }

  const day = await limiters.day.limit(clientId);
  if (!day.success) {
    return limited("per_day", "rate_limited", 429, day);
  }

  const parsed = await parseAskAiBody(req);
  if (!parsed.ok) {
    return rejected(
      parsed.code === "too_large" ? "body_too_large" : "bad_request",
      parsed.code,
      parsed.code === "too_large" ? 413 : 400
    );
  }

  if (limiters.global) {
    const global = await limiters.global.limit("global");
    if (!global.success) {
      return limited(
        global.source === "unavailable" ? "store_unavailable" : "global_cap",
        "busy",
        503,
        global
      );
    }
  }

  return { messages: parsed.messages, ok: true, traceId: parsed.traceId };
};
