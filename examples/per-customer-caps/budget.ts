/**
 * The example's budget layer: per-end-customer monthly spend caps, estimated
 * from sandbox lifetime x a fixed hourly rate, plus signed 80%/100% webhook
 * alerts. It stands in for what sbox cloud runs inside its gateway; the
 * shapes here (the QuotaExceeded error, the `budget.threshold` payload, the
 * `sbox-signature` header) mirror the hosted ones.
 */
import { createHmac, randomBytes } from "node:crypto";

import { SandboxError } from "sbox-sdk";
import type { GatewayEvent } from "sbox-sdk/cloud/server";

export const RATE_USD_PER_HOUR = 0.36;

/** The hosted dashboard URL a refused create points at. */
const CAP_PAGE = "https://platform.sbox-sdk.dev/~/customers";

export type Threshold = 80 | 100;

/**
 * A controllable clock, so the demo accrues a month's worth of spend in
 * seconds of real time instead of wall-clock hours.
 */
export interface Clock {
  now(): number;
  advance(seconds: number): void;
}

export const createClock = (startMs = Date.now()): Clock => {
  let at = startMs;
  return {
    advance(seconds: number): void {
      at += seconds * 1000;
    },
    now(): number {
      return at;
    },
  };
};

/** "$10.46". Amounts under a cent keep two significant digits. */
export const money = (v: number): string => {
  if (!Number.isFinite(v)) {
    return "$?";
  }
  if (v > 0 && v < 0.000001) {
    return "<$0.000001";
  }
  if (!(v > 0 && v < 0.01)) {
    return `$${v.toFixed(2)}`;
  }
  const digits = 1 - Math.floor(Math.log10(v));
  return `$${v.toFixed(digits).replace(/\.?0+$/u, "")}`;
};

/** The message a refused create carries, hosted shape. */
export const quotaMessage = (
  customerId: string,
  spentUsd: number,
  capUsd: number
): string =>
  `customer ${JSON.stringify(customerId)} monthly budget reached (${money(spentUsd)} of ${money(capUsd)}); raise it at ${CAP_PAGE}`;

/** Highest threshold reached, or null below 80%. A $0 cap never alerts. */
export const thresholdFor = (
  spentUsd: number,
  capUsd: number
): Threshold | null => {
  if (!(capUsd > 0)) {
    return null;
  }
  const ratio = spentUsd / capUsd;
  if (ratio >= 1) {
    return 100;
  }
  if (ratio >= 0.8) {
    return 80;
  }
  return null;
};

/** "2026-12": the calendar month (UTC) an alert belongs to. */
export const monthKey = (at: Date): string =>
  `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;

/**
 * The error sbox cloud's gateway throws for a create past a spend cap.
 * `retryable` is false because retrying cannot help until the cap is raised
 * or the month rolls over; `reason` marks it a budget refusal (rather than a
 * rate limit, which is also QuotaExceeded but retryable).
 */
export class BudgetExceededError extends SandboxError {
  readonly reason = "budget";

  constructor(message: string) {
    super("QuotaExceeded", message, {
      provider: "gateway",
      retryable: false,
    });
    this.name = "BudgetExceededError";
  }
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, Stripe style. */
export const signWebhook = (
  secret: string,
  body: string,
  t: number
): string => {
  const mac = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${mac}`;
};

interface LiveSandbox {
  customerId: string;
  startedMs: number;
  endedMs?: number;
}

export interface BudgetAlert {
  customerId: string;
  threshold: Threshold;
  spentUsd: number;
  capUsd: number;
  month: string;
}

export interface BudgetsOptions {
  /** Simulated clock: spend, alert months and signature timestamps all move with it. */
  clock: Clock;
  /** Cost estimate per sandbox-hour. */
  rateUsdPerHour?: number;
  /** Where `budget.threshold` alerts are POSTed, and the signing secret. */
  webhook?: { url: string; secret: string };
  fetch?: typeof fetch;
  /** Delivery timeout, ms. */
  webhookTimeoutMs?: number;
}

export interface Budgets {
  /** Monthly cap for a customer, USD. Undefined: uncapped. */
  capFor(customerId: string): number | undefined;
  /** Set or replace a customer's monthly cap (what the dashboard would do). */
  setCap(customerId: string, capUsd: number): void;
  /** Estimated month-to-date spend for a customer, USD. */
  spendOf(customerId: string): number;
  /** Throw BudgetExceededError when the customer is at or over its cap. */
  enforceCreate(customerId: string): void;
  /** Feed gateway usage events (creates tag the customer, destroys stop spend). */
  record(event: GatewayEvent): void;
  /** Deliver any threshold newly crossed since the last check. */
  tick(): void;
  /** Wait for in-flight webhook deliveries. */
  flush(): Promise<void>;
  /** Webhook deliveries that failed. */
  readonly deliveryErrors: unknown[];
}

export const createBudgets = (opts: BudgetsOptions): Budgets => {
  const rate = opts.rateUsdPerHour ?? RATE_USD_PER_HOUR;
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const caps = new Map<string, number>();
  const live = new Map<string, LiveSandbox>();
  const alerted = new Set<string>();
  const pending: Promise<void>[] = [];
  const deliveryErrors: unknown[] = [];

  const spendOf = (customerId: string): number => {
    const now = opts.clock.now();
    let ms = 0;
    for (const sb of live.values()) {
      if (sb.customerId === customerId) {
        ms += (sb.endedMs ?? now) - sb.startedMs;
      }
    }
    return (ms / 3_600_000) * rate;
  };

  const send = async (alert: BudgetAlert): Promise<void> => {
    const { webhook } = opts;
    if (!webhook) {
      return;
    }
    const event = {
      created: new Date(opts.clock.now()).toISOString(),
      data: {
        accountId: "local",
        capUsd: alert.capUsd,
        label: alert.customerId,
        month: alert.month,
        scope: "customer",
        // To the micro-dollar: a sub-cent cap's spend must not read as 0.
        spentUsd: Math.round(alert.spentUsd * 1e6) / 1e6,
        subject: alert.customerId,
        threshold: alert.threshold,
      },
      id: `evt_${randomBytes(8).toString("hex")}`,
      type: "budget.threshold",
    };
    const body = JSON.stringify(event);
    const t = Math.floor(opts.clock.now() / 1000);
    try {
      const res = await fetchImpl(webhook.url, {
        body,
        headers: {
          "content-type": "application/json",
          "sbox-event-id": event.id,
          "sbox-signature": signWebhook(webhook.secret, body, t),
          "user-agent": "sbox-alerts/1",
        },
        method: "POST",
        signal: AbortSignal.timeout(opts.webhookTimeoutMs ?? 5000),
      });
      try {
        await res.body?.cancel();
      } catch {
        // best-effort drain
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`webhook answered ${res.status}`);
      }
    } catch (error) {
      deliveryErrors.push(error);
    }
  };

  const observe = (): void => {
    const month = monthKey(new Date(opts.clock.now()));
    for (const [customerId, capUsd] of caps) {
      const threshold = thresholdFor(spendOf(customerId), capUsd);
      if (threshold === null) {
        continue;
      }
      // Reaching 100% first skips the 80% alert: nobody is told "80%" after
      // "100%".
      if (threshold === 100) {
        alerted.add(`${month}:${customerId}:80`);
      }
      const key = `${month}:${customerId}:${threshold}`;
      if (alerted.has(key)) {
        continue;
      }
      alerted.add(key);
      pending.push(
        send({
          capUsd,
          customerId,
          month,
          spentUsd: spendOf(customerId),
          threshold,
        })
      );
    }
  };

  return {
    capFor: (customerId) => caps.get(customerId),
    deliveryErrors,
    enforceCreate(customerId) {
      observe();
      const cap = caps.get(customerId);
      if (cap === undefined) {
        return;
      }
      const spent = spendOf(customerId);
      if (spent >= cap) {
        throw new BudgetExceededError(quotaMessage(customerId, spent, cap));
      }
    },
    async flush() {
      while (pending.length > 0) {
        await Promise.allSettled(pending.splice(0));
      }
    },
    record(event) {
      if (event.type === "sandbox.create" && event.ok && event.sandboxId) {
        live.set(event.sandboxId, {
          customerId: event.customerId ?? "",
          startedMs: opts.clock.now(),
        });
      }
      if (event.type === "sandbox.destroy" && event.ok) {
        const sb = live.get(event.sandboxId);
        if (sb) {
          sb.endedMs = opts.clock.now();
        }
      }
    },
    setCap: (customerId, capUsd) => {
      caps.set(customerId, capUsd);
    },
    spendOf,
    tick: observe,
  };
};
