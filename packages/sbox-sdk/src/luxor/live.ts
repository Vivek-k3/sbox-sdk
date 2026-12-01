import type { LiveConfig } from "../live/types.js";
import { luxor } from "./index.js";

export const live: LiveConfig = {
  name: "luxor",
  env: [],
  available: async () =>
    [
      "LUXOR_API_KEY",
      "LUXOR_AUTH_TOKEN",
      "TENKI_API_KEY",
      "TENKI_AUTH_TOKEN",
    ].some((key) => Boolean(process.env[key])),
  make: () => luxor(),
  conformance: {
    workdir: "/home/tenki",
    template: { source: { image: "sandbox" } },
  },
};
