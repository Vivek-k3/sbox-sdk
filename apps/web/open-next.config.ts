import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// The site is fully static at build time (no `revalidate` timers, no
// revalidateTag/Path), so prerendered pages are served read-only from Workers
// Static Assets: no R2, KV, D1 or Durable Objects needed (free plan).
export default defineCloudflareConfig({
  enableCacheInterception: true,
  incrementalCache: staticAssetsIncrementalCache,
});
