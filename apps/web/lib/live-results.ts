"use client";

import { useEffect, useState } from "react";

import { liveVerification } from "@/lib/capabilities";
import type { LiveVerification } from "@/lib/capabilities";
import {
  isValidRemoteRecord,
  mergeLiveVerification,
} from "@/lib/live-results-core";

export { mergeLiveVerification };

export const LIVE_VERIFY_PROVIDERS = [
  "e2b",
  "daytona",
  "modal",
  "vercel",
] as const;

export const LIVE_RESULTS_BASE_URL =
  "https://raw.githubusercontent.com/Vivek-k3/sbox-sdk/live-results";

const LIVE_PROVIDER_SET: ReadonlySet<string> = new Set(LIVE_VERIFY_PROVIDERS);
const inflight = new Map<string, Promise<LiveVerification | null>>();

const fetchProviderLiveResult = (
  provider: string
): Promise<LiveVerification | null> => {
  if (!LIVE_PROVIDER_SET.has(provider)) {
    return Promise.resolve(null);
  }
  const existing = inflight.get(provider);
  if (existing) {
    return existing;
  }
  const promise = (async (): Promise<LiveVerification | null> => {
    try {
      const res = await fetch(`${LIVE_RESULTS_BASE_URL}/${provider}.json`);
      if (!res.ok) {
        return null;
      }
      const data: unknown = await res.json();
      return isValidRemoteRecord(data) ? data : null;
    } catch {
      return null;
    }
  })();
  inflight.set(provider, promise);
  return promise;
};

/** Fetches the latest `live-results` JSON reports for all scheduled providers. */
export const useLiveResults = (): Record<string, LiveVerification> => {
  const [results, setResults] = useState<Record<string, LiveVerification>>({});

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const entries = await Promise.all(
        LIVE_VERIFY_PROVIDERS.map(
          async (id) => [id, await fetchProviderLiveResult(id)] as const
        )
      );
      if (cancelled) {
        return;
      }
      const next: Record<string, LiveVerification> = {};
      for (const [id, rec] of entries) {
        if (rec) {
          next[id] = rec;
        }
      }
      if (Object.keys(next).length > 0) {
        setResults(next);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  return results;
};

/** Returns the merged static + `live-results` record for one provider. */
export const useLiveVerification = (
  provider: string
): LiveVerification | null => {
  const staticRecord = liveVerification(provider);
  const [remote, setRemote] = useState<LiveVerification | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const rec = await fetchProviderLiveResult(provider);
      if (!cancelled && rec) {
        setRemote(rec);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [provider]);

  return mergeLiveVerification(staticRecord, remote);
};
