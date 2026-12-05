import type { LiveConfig } from "../live/types.js";
import { archil } from "./index.js";

export const live: LiveConfig = {
  name: "archil",
  env: ["ARCHIL_API_KEY"],
  make: () => archil(),
  conformance: { workdir: "/tmp" },
};
