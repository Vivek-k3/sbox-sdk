import type { LiveConfig } from "../live/types.js";
import { cloudflare } from "./index.js";

/**
 * Cloudflare sandboxes only exist inside a Worker: the provider needs the
 * `env.Sandbox` Durable Object binding backed by `Sandbox` from
 * `sbox-sdk/cloudflare/worker` (and Containers on Cloudflare's runtime), which
 * Node cannot obtain directly.
 *
 * The Node live suite therefore skips here. To live-verify 1.0, deploy
 * `examples/cloudflare-worker` (or run `wrangler dev`) and `POST /conformance`,
 * which runs `runConformance(cloudflare({ binding: env.Sandbox, previewOrigin }), { live: true })`
 * inside the Worker.
 */
export const live: LiveConfig = {
  available: async () => false,
  env: [],
  make: () => cloudflare({ binding: undefined as never }),
  name: "cloudflare",
};
