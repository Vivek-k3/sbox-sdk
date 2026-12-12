/**
 * Pure helpers for the `live-results` reports: validation of the remote JSON
 * and merging it with the static baseline. Kept free of React and path aliases
 * so the SDK test suite can import it.
 */
import type { LiveVerification } from "./capabilities";

const RUN_URL =
  /^https:\/\/github\.com\/Vivek-k3\/sbox-sdk\/actions\/runs\/\d+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_FAILURES = 50;
const MAX_TEXT = 300;

const isCount = (val: unknown): val is number =>
  typeof val === "number" && Number.isInteger(val) && val >= 0;
const isCountOrNull = (val: unknown): val is number | null =>
  val === null || isCount(val);
const isDateOrNull = (val: unknown): val is string | null =>
  val === null || (typeof val === "string" && DATE.test(val));
const isShortText = (val: unknown): val is string =>
  typeof val === "string" && val.length <= MAX_TEXT;

const hasValidFailures = (val: unknown): boolean =>
  val === undefined ||
  (Array.isArray(val) && val.length <= MAX_FAILURES && val.every(isShortText));

const hasValidRunUrl = (val: unknown): boolean =>
  val === undefined || (typeof val === "string" && RUN_URL.test(val));

const hasValidOptionalDate = (val: unknown): boolean =>
  val === undefined || isDateOrNull(val);

/**
 * Accepts only well-formed records: the file is fetched from a branch at
 * runtime, so every field the UI renders (or links to) is checked.
 */
export const isValidRemoteRecord = (
  data: unknown
): data is LiveVerification => {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return false;
  }
  const rec = data as Record<string, unknown>;
  return (
    typeof rec.date === "string" &&
    DATE.test(rec.date) &&
    isCount(rec.failed) &&
    hasValidFailures(rec.failures) &&
    hasValidRunUrl(rec.runUrl) &&
    hasValidOptionalDate(rec.failingSince) &&
    hasValidOptionalDate(rec.lastVerified) &&
    isShortText(rec.notes) &&
    isCountOrNull(rec.passed) &&
    isCountOrNull(rec.skipped) &&
    (rec.sdkVersion === null || isShortText(rec.sdkVersion))
  );
};

/**
 * Combines a static `verified.json` record with the latest dated report from
 * the `live-results` branch. Preserves `lastVerified` when the remote run
 * failed and keeps the newer static record if the remote date is older.
 */
export const mergeLiveVerification = (
  staticRecord: LiveVerification | null,
  remote: LiveVerification | null
): LiveVerification | null => {
  if (!remote) {
    return staticRecord;
  }
  if (staticRecord?.date && remote.date && remote.date < staticRecord.date) {
    return staticRecord;
  }
  if (
    (remote.failed ?? 0) > 0 &&
    !remote.lastVerified &&
    staticRecord?.date &&
    (staticRecord.failed ?? 0) === 0
  ) {
    return { ...remote, lastVerified: staticRecord.date };
  }
  return remote;
};
