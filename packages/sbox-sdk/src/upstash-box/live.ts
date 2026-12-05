import type { LiveConfig } from "../live/types.js";
import { upstashBox } from "./index.js";

export const live: LiveConfig = {
  conformance: {
    // Boxes run as `boxuser`; /tmp is writable.
    workdir: "/tmp",
  },
  env: ["UPSTASH_BOX_API_KEY"],
  make: () =>
    upstashBox({
      apiKey: process.env.UPSTASH_BOX_API_KEY!,
      ...(process.env.UPSTASH_BOX_BASE_URL
        ? { baseUrl: process.env.UPSTASH_BOX_BASE_URL }
        : {}),
    }),
  name: "upstash-box",
};

/**
 * Runs next to the ordinary variant whenever UPSTASH_BOX_API_KEY is set; run
 * it alone with SBOX_LIVE=upstash-box-ephemeral.
 */
export const ephemeralLive: LiveConfig = {
  ...live,
  name: "upstash-box-ephemeral",
  make: () =>
    upstashBox({
      apiKey: process.env.UPSTASH_BOX_API_KEY!,
      ephemeral: true,
      ...(process.env.UPSTASH_BOX_BASE_URL
        ? { baseUrl: process.env.UPSTASH_BOX_BASE_URL }
        : {}),
    }),
  conformance: {
    ...live.conformance,
    spec: { lifecycle: { maxAgeMs: 600_000 } },
  },
};

export const liveVariants: LiveConfig[] = [ephemeralLive];
