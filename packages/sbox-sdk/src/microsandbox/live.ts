import type { LiveConfig } from "../live/types.js";
import { microsandbox } from "./index.js";

/** Explicit opt-in: the live suite boots local microVMs and pulls OCI images. */
export const live: LiveConfig = {
  conformance: { spec: { template: process.env.MSB_IMAGE ?? "alpine:3.22" } },
  env: ["MSB_LIVE"],
  make: () => microsandbox(),
  name: "microsandbox",
};
