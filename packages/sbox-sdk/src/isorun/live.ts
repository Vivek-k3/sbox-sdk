import type { LiveConfig } from "../live/types.js";
import { isorun } from "./index.js";

/**
 * Live run: needs a key from the Isorun dashboard (https://app.isorun.ai). The
 * runner URL comes from the key's region. Isorun sandboxes have no labels, so
 * the checks that read `metadata` back (getInfo, filtered list, getOrCreate)
 * can't apply; the unit tests cover running state and plain listing instead.
 */
export const live: LiveConfig = {
  conformance: {
    skip: [
      "lifecycle: getInfo reports live running state",
      "client: list honors capability and filter",
      "client: getOrCreate returns the same sandbox by name",
      "lifecycle: destroyed sandbox is not listed as running",
    ],
    spec: {
      ...(process.env.ISORUN_IMAGE
        ? { template: process.env.ISORUN_IMAGE }
        : {}),
    },
    workdir: "/tmp",
  },
  env: ["ISORUN_API_KEY"],
  make: () =>
    isorun({
      apiKey: process.env.ISORUN_API_KEY!,
      ...(process.env.ISORUN_API_URL
        ? { apiUrl: process.env.ISORUN_API_URL }
        : {}),
    }),
  name: "isorun",
};
