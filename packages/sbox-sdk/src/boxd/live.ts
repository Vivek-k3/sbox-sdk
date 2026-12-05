import type { LiveConfig } from "../live/types.js";
import { boxd } from "./index.js";

export const live: LiveConfig = {
  name: "boxd",
  env: [],
  available: async () => !!(process.env.BOXD_API_KEY || process.env.BOXD_TOKEN),
  make: () =>
    boxd({ org: process.env.BOXD_ORG, region: process.env.BOXD_REGION }),
  conformance: { template: { source: { image: "ubuntu:24.04" } } },
};
