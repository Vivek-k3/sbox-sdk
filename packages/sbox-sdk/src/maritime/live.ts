import type { LiveConfig } from "../live/types.js";
import { maritime } from "./index.js";

export const live: LiveConfig = {
  name: "maritime",
  env: ["MARITIME_API_KEY"],
  make: () => maritime({}),
  conformance: { workdir: "/tmp" },
};
