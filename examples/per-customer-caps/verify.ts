import { createHmac, timingSafeEqual } from "node:crypto";

/** Signatures older (or newer) than this many seconds are refused. */
export const TOLERANCE_SECONDS = 300;

/**
 * Checks `sbox-signature: t=<unix seconds>,v1=<hex>`: HMAC-SHA256 of
 * "<t>.<raw body>" with the endpoint's signing secret. Pass the raw request
 * body exactly as received, before any JSON parsing.
 */
export const verifySignature = (
  body: string,
  header: string,
  secret: string,
  nowSeconds = Date.now() / 1000
): boolean => {
  const fields = new Map(
    header.split(",").map((part) => {
      const i = part.indexOf("=");
      return [part.slice(0, i).trim(), part.slice(i + 1).trim()] as const;
    })
  );
  // Sign the timestamp exactly as sent, never a re-formatted number.
  const t = fields.get("t") ?? "";
  if (!/^\d{1,12}$/u.test(t)) {
    return false;
  }
  if (Math.abs(nowSeconds - Number(t)) > TOLERANCE_SECONDS) {
    return false;
  }
  const v1 = fields.get("v1") ?? "";
  if (!/^[0-9a-f]{64}$/iu.test(v1)) {
    return false;
  }
  const want = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  const got = Buffer.from(v1, "hex");
  return got.length === want.length && timingSafeEqual(got, want);
};

/**
 * Remembers delivery ids for the tolerance window, so a replayed or retried
 * delivery is processed once. In-memory: use your database in production.
 */
export const seenIds = (ttlMs = TOLERANCE_SECONDS * 2 * 1000) => {
  const seen = new Map<string, number>();
  return (id: string, now = Date.now()): boolean => {
    for (const [k, at] of seen) {
      if (now - at > ttlMs) {
        seen.delete(k);
      }
    }
    if (seen.has(id)) {
      return true;
    }
    seen.set(id, now);
    return false;
  };
};
