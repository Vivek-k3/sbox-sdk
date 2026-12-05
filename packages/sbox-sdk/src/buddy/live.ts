import type { LiveConfig } from "../live/types.js";
import { buddy } from "./index.js";

/** Opt-in only: the shared live runner creates billable Buddy VMs. */
export const live: LiveConfig = {
  name: "buddy",
  env: ["BUDDY_TOKEN", "BUDDY_WORKSPACE", "BUDDY_PROJECT"],
  make: () =>
    buddy({
      previewAuth: {
        username: "sbox",
        password: process.env.BUDDY_PREVIEW_PASSWORD ?? crypto.randomUUID(),
      },
    }),
  conformance: { workdir: "/tmp" },
};
