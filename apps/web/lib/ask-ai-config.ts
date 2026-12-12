/**
 * Ask AI configuration, read from the environment at request time.
 *
 * Cost rules this file enforces:
 * - The model is only ever what `OPENROUTER_MODEL` says, or the free auto-router.
 *   There is no second model, no fallback list and no second key.
 * - A model counts as free only if it is `openrouter/free` or ends in `:free`.
 *   Anything else is treated as paid, so a typo can never be "free by accident".
 * - A paid model always has a hard daily cap: `ASK_AI_DAILY_CAP`, or
 *   `DEFAULT_PAID_DAILY_CAP` when it is unset or invalid. A value of 0 or a
 *   non-number never means "unlimited".
 */

/**
 * Model used when `OPENROUTER_MODEL` is unset. `openrouter/free` is OpenRouter's
 * free auto-router: it picks an available free, tool-capable model per request.
 * Pin a specific one via `OPENROUTER_MODEL` (it must support function calling for
 * `search`).
 */
export const DEFAULT_MODEL = "openrouter/free";

/** Daily request cap applied to a paid model when `ASK_AI_DAILY_CAP` is not set. */
export const DEFAULT_PAID_DAILY_CAP = 300;

export const DEFAULT_PER_MINUTE = 10;
export const DEFAULT_PER_MINUTE_WINDOW_SECONDS = 60;
export const DEFAULT_PER_IP_DAILY = 50;

/** Length of the "daily" windows, in seconds. */
export const DAY_SECONDS = 86_400;

/**
 * Largest request body we will read. The panel sends slimmed text turns (a few
 * KB), but older cached clients still send full `search` tool results, which
 * can reach ~32 KB per turn. Token cost is bounded by the sanitising in
 * `ask-ai-request.ts`, not by this; this only stops a huge body being buffered.
 */
export const MAX_BODY_BYTES = 256 * 1024;
/** Longest question accepted; mirrors the composer's "N / 1000" counter. */
export const MAX_INPUT_CHARS = 1000;
/** How many recent messages are forwarded to the model. */
export const MAX_HISTORY_MESSAGES = 6;
/** Earlier turns are truncated to this many characters each. */
export const MAX_HISTORY_MESSAGE_CHARS = 4000;
/** Output token ceiling for each model step. */
export const MAX_OUTPUT_TOKENS = 1024;

export interface AskAiConfig {
  modelId: string;
  /** True only for `openrouter/free` and `:free` models. */
  free: boolean;
  perMinute: { max: number; windowSeconds: number };
  perIpDaily: { max: number };
  /** Global requests per 24h across all IPs; `null` means no global cap. */
  dailyCap: number | null;
}

export const isFreeModel = (modelId: string): boolean =>
  modelId === DEFAULT_MODEL || modelId.endsWith(":free");

/** A positive integer from an env string, otherwise `fallback`. Never 0. */
export const parsePositiveInt = (
  value: string | undefined,
  fallback: number
): number => {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

type Env = Record<string, string | undefined>;

export const resolveAskAiConfig = (env: Env = process.env): AskAiConfig => {
  const modelId = env.OPENROUTER_MODEL?.trim() || DEFAULT_MODEL;
  const free = isFreeModel(modelId);

  const explicitCap = parsePositiveInt(env.ASK_AI_DAILY_CAP, 0);
  let dailyCap: number | null = null;
  if (explicitCap > 0) {
    dailyCap = explicitCap;
  } else if (!free) {
    dailyCap = DEFAULT_PAID_DAILY_CAP;
  }

  return {
    dailyCap,
    free,
    modelId,
    perIpDaily: {
      max: parsePositiveInt(env.AI_RATELIMIT_DAILY_MAX, DEFAULT_PER_IP_DAILY),
    },
    perMinute: {
      max: parsePositiveInt(env.AI_RATELIMIT_MAX, DEFAULT_PER_MINUTE),
      windowSeconds: parsePositiveInt(
        env.AI_RATELIMIT_WINDOW_SECONDS,
        DEFAULT_PER_MINUTE_WINDOW_SECONDS
      ),
    },
  };
};
