import type { LiveConfig } from "../live/types.js";
import { styne } from "./index.js";

/**
 * Live run: needs a key from the styne.ai dashboard. The default template
 * (`default`, alias `base`) runs commands as root; /tmp is writable. The
 * template check boots a public Docker Hub image, which Styne prepares on the
 * first create (the adapter repeats the create while it answers `202`).
 */
export const live: LiveConfig = {
  conformance: {
    spec: {
      ...(process.env.STYNE_TEMPLATE
        ? { template: process.env.STYNE_TEMPLATE }
        : {}),
    },
    template: { source: { image: "python:3.12-slim" } },
    workdir: "/tmp",
  },
  env: ["STYNE_API_KEY"],
  make: () =>
    styne({
      apiKey: process.env.STYNE_API_KEY!,
      ...(process.env.STYNE_API_URL
        ? { apiUrl: process.env.STYNE_API_URL }
        : {}),
      ...(process.env.STYNE_REGION ? { region: process.env.STYNE_REGION } : {}),
    }),
  name: "styne",
};
