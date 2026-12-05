import type { LiveConfig } from "../live/types.js";
import { baseten } from "./index.js";

export const live: LiveConfig = {
  name: "baseten",
  env: ["BASETEN_API_KEY"],
  available: async () => Number(process.versions.node.split(".")[0]) >= 22,
  make: () =>
    baseten({
      apiKey: process.env.BASETEN_API_KEY!,
      teamId: process.env.BASETEN_TEAM_ID,
      image: process.env.BASETEN_IMAGE,
      region: process.env.BASETEN_REGION,
      baseUrl: process.env.BASETEN_BASE_URL,
    }),
  conformance: { workdir: "/tmp" },
};
