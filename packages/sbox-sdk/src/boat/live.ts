import type { LiveConfig } from "../live/types.js";
import { boat } from "./index.js";

export const live: LiveConfig = {
  name: "boat",
  env: ["BOAT_API_KEY"],
  make: () =>
    boat({
      apiKey: process.env.BOAT_API_KEY!,
      baseUrl: process.env.BOAT_API_BASE,
      type: "small",
    }),
  conformance: { workdir: "/tmp", spec: { lifecycle: { maxAgeMs: 600_000 } } },
};
