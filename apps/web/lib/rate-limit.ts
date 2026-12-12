/**
 * Fair-use rate limiting for the anonymous Ask AI endpoint.
 *
 * The docs assistant has no user accounts, so an open `/api/chat` route is a
 * cost/abuse vector. We throttle per client IP (a cookie "session" is trivially
 * reset, an IP is the honest fair-use key) and, for paid models, in total.
 *
 * Each limiter prefers Upstash Redis when it is configured
 * (`UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`), the only option that
 * stays correct across Vercel's many short-lived serverless instances.
 * Otherwise, and whenever Upstash errors (for example its monthly command quota
 * is spent), it falls back to an in-memory window. The in-memory window is best
 * effort: each warm instance counts on its own, so the real ceiling is the limit
 * times the number of instances, and it resets on every cold start.
 *
 * A limiter created with `failClosed` refuses requests instead of falling back
 * when a configured Redis errors. The global paid-model cap uses that so a
 * broken store can never turn a hard cap into a soft one.
 */

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds at which the window resets. */
  reset: number;
  /**
   * Which backend answered. `unavailable` means a fail-closed limiter could
   * not reach its store and denied the request.
   */
  source: "shared" | "memory" | "unavailable";
}

export interface LimiterOptions {
  /** Redis key prefix. Must be unique per limiter. */
  prefix: string;
  max: number;
  windowSeconds: number;
  /** `sliding` is smoother; `fixed` costs fewer Redis commands for long windows. */
  algorithm?: "sliding" | "fixed";
  /** Deny, rather than fall back to memory, when a configured store errors. */
  failClosed?: boolean;
}

export interface RateLimiter {
  limit: (id: string) => Promise<RateLimitResult>;
}

interface SharedLimiter {
  limit: (id: string) => Promise<{
    success: boolean;
    limit: number;
    remaining: number;
    reset: number;
  }>;
}

/** Builds the shared (Redis) limiter, or `null` when Redis is not configured. */
export type SharedFactory = (
  options: LimiterOptions
) => Promise<SharedLimiter | null>;

export interface LimiterDeps {
  now?: () => number;
  shared?: SharedFactory;
}

/** Best identifier we have for an anonymous client: the forwarded IP. */
export const getClientId = (req: Request): string => {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0]?.trim() || "unknown";
  }
  return req.headers.get("x-real-ip") ?? "unknown";
};

// --- Upstash (lazy, optional) -------------------------------------------------

const MAX_BUCKETS = 10_000;

const defaultSharedFactory: SharedFactory = async (options) => {
  if (
    !(
      process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN
    )
  ) {
    return null;
  }

  try {
    const [{ Ratelimit }, { Redis }] = await Promise.all([
      import("@upstash/ratelimit"),
      import("@upstash/redis"),
    ]);
    const window = `${options.windowSeconds} s` as const;
    return new Ratelimit({
      analytics: false,
      limiter:
        options.algorithm === "fixed"
          ? Ratelimit.fixedWindow(options.max, window)
          : Ratelimit.slidingWindow(options.max, window),
      prefix: options.prefix,
      redis: Redis.fromEnv(),
    });
  } catch {
    // Package missing or Redis misconfigured: degrade to in-memory.
    return null;
  }
};

/** Create a limiter. Pass `deps` only in tests. */
export const createRateLimiter = (
  options: LimiterOptions,
  deps: LimiterDeps = {}
): RateLimiter => {
  const now = deps.now ?? Date.now;
  const windowMs = options.windowSeconds * 1000;
  const buckets = new Map<string, number[]>();
  let shared: Promise<SharedLimiter | null> | undefined;

  const inMemory = (id: string): RateLimitResult => {
    const at = now();
    const recent = (buckets.get(id) ?? []).filter((t) => at - t < windowMs);

    if (recent.length >= options.max) {
      buckets.set(id, recent);
      return {
        limit: options.max,
        remaining: 0,
        reset: recent[0] + windowMs,
        source: "memory",
        success: false,
      };
    }

    recent.push(at);
    buckets.set(id, recent);

    // Keep the map bounded: drop expired buckets, then the oldest if still full.
    if (buckets.size > MAX_BUCKETS) {
      for (const [key, times] of buckets) {
        if (times.every((t) => at - t >= windowMs)) {
          buckets.delete(key);
        }
      }
      while (buckets.size > MAX_BUCKETS) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        buckets.delete(oldest);
      }
    }

    return {
      limit: options.max,
      remaining: options.max - recent.length,
      reset: recent[0] + windowMs,
      source: "memory",
      success: true,
    };
  };

  return {
    limit: async (id) => {
      shared ??= (deps.shared ?? defaultSharedFactory)(options);
      const store = await shared;
      if (!store) {
        return inMemory(id);
      }

      try {
        const result = await store.limit(id);
        return {
          limit: result.limit,
          remaining: result.remaining,
          reset: result.reset,
          source: "shared",
          success: result.success,
        };
      } catch {
        // Redis is configured but erroring (quota spent, network). Never 500.
        if (options.failClosed) {
          return {
            limit: options.max,
            remaining: 0,
            reset: now() + 60_000,
            source: "unavailable",
            success: false,
          };
        }
        return inMemory(id);
      }
    },
  };
};
