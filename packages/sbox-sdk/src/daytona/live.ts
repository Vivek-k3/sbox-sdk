import type { LiveConfig } from "../live/types.js";
import { daytona } from "./index.js";

/**
 * Checks the default Daytona sandbox can't run on our test account (verified
 * 2026-12-12): fork and pause answer 422 "not supported for this sandbox"
 * (the adapter maps that to NotSupported), a sandbox snapshot takes longer
 * than 5 minutes, and template builds answer 403 for this API key. Set
 * `DAYTONA_LIVE_ALL=1` to run them anyway on an account that allows them.
 */
const ACCOUNT_GATED = [
  "fork: clone sees parent files",
  "lifecycle: pause/resume keeps files",
  "snapshots: create returns a ref",
  "templates: build, cache hit, boot from template",
];

export const live: LiveConfig = {
  conformance: {
    skip: process.env.DAYTONA_LIVE_ALL ? [] : ACCOUNT_GATED,
    template: {
      source: {
        context: { "hello.txt": "hi" },
        dockerfile:
          "FROM debian:bookworm-slim\nCOPY hello.txt /app/hello.txt\n",
      },
    },
  },
  env: ["DAYTONA_API_KEY"],
  make: () =>
    daytona({
      apiKey: process.env.DAYTONA_API_KEY,
      target: process.env.DAYTONA_TARGET,
    }),
  name: "daytona",
};
