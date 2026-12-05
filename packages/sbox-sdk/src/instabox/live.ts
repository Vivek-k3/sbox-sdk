import type { LiveConfig } from "../live/types.js";
import { instabox } from "./index.js";

export const live: LiveConfig = {
  name: "instabox",
  env: ["INSTABOX_API_KEY"],
  make: () =>
    instabox({
      apiKey: process.env.INSTABOX_API_KEY,
      apiUrl: process.env.INSTABOX_API_URL,
      vault: false,
    }),
  conformance: {
    workdir: "/tmp",
    spec: process.env.INSTABOX_TEMPLATE
      ? { template: process.env.INSTABOX_TEMPLATE }
      : {},
  },
};
