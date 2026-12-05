import type { LiveConfig } from "../live/types.js";
import { microsandboxCloud } from "../microsandbox/index.js";

/** Explicit opt-in: managed cloud QA can incur provider charges. */
export const live: LiveConfig = {
  conformance: {
    skip: ["snapshots: create returns a ref"], // Cloud requires a stopped source.
    spec: { template: process.env.MSB_IMAGE ?? "alpine:3.22" },
  },
  env: ["MSB_API_KEY", "MSB_CLOUD_LIVE"],
  make: () => microsandboxCloud(),
  name: "microsandbox-cloud",
};
