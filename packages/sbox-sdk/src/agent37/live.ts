import type { LiveConfig } from "../live/types.js";
import { agent37 } from "./index.js";

/**
 * Live run: needs a funded workspace (a create checks for one day of the
 * instance's running rate) and a key from
 * https://www.agent37.com/dashboard/cloud/api-keys. The default template,
 * `agent37-base`, runs exec as `node`; /tmp is writable.
 */
export const live: LiveConfig = {
  conformance: {
    spec: {
      ...(process.env.AGENT37_TEMPLATE
        ? { template: process.env.AGENT37_TEMPLATE }
        : {}),
      ...(process.env.AGENT37_REGION
        ? { region: process.env.AGENT37_REGION }
        : {}),
    },
    workdir: "/tmp",
  },
  env: ["AGENT37_API_KEY"],
  make: () =>
    agent37({
      apiKey: process.env.AGENT37_API_KEY!,
      ...(process.env.AGENT37_INSTANCE_TYPE
        ? {
            instanceType: process.env.AGENT37_INSTANCE_TYPE as
              | "default"
              | "vm"
              | "performance",
          }
        : {}),
    }),
  name: "agent37",
};
