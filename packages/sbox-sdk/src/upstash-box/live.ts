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
