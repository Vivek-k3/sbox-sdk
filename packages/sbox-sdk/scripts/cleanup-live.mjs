#!/usr/bin/env node
/**
 * Destroys any sandboxes tagged `sbox-conformance` on the selected live
 * providers. Intended as an `always()` cleanup safety net after `test:live`
 * (or after a cancelled/timed-out run). Run `pnpm --filter sbox-sdk build`
 * first so `dist/` is present.
 */
import { join } from "node:path";

const here = import.meta.dirname;
const dist = join(here, "..", "dist");

const PROVIDERS = {
  daytona: {
    hasCreds: () => Boolean(process.env.DAYTONA_API_KEY),
    make: async () => {
      const { daytona } = await import(join(dist, "daytona", "index.js"));
      return daytona({
        apiKey: process.env.DAYTONA_API_KEY,
        target: process.env.DAYTONA_TARGET || undefined,
      });
    },
  },
  e2b: {
    hasCreds: () => Boolean(process.env.E2B_API_KEY),
    make: async () => {
      const { e2b } = await import(join(dist, "e2b", "index.js"));
      return e2b({
        apiKey: process.env.E2B_API_KEY,
        domain: process.env.E2B_DOMAIN || undefined,
      });
    },
  },
  modal: {
    hasCreds: () =>
      Boolean(process.env.MODAL_TOKEN_ID && process.env.MODAL_TOKEN_SECRET),
    make: async () => {
      const { modal } = await import(join(dist, "modal", "index.js"));
      return modal({
        appName: process.env.MODAL_APP_NAME || "sbox-sdk-live",
        environment: process.env.MODAL_ENVIRONMENT || undefined,
        tokenId: process.env.MODAL_TOKEN_ID,
        tokenSecret: process.env.MODAL_TOKEN_SECRET,
      });
    },
  },
  vercel: {
    hasCreds: () =>
      Boolean(
        process.env.VERCEL_OIDC_TOKEN ||
        (process.env.VERCEL_TOKEN &&
          process.env.VERCEL_TEAM_ID &&
          process.env.VERCEL_PROJECT_ID)
      ),
    make: async () => {
      const { vercel } = await import(join(dist, "vercel", "index.js"));
      return vercel({
        projectId: process.env.VERCEL_PROJECT_ID || undefined,
        teamId: process.env.VERCEL_TEAM_ID || undefined,
        token: process.env.VERCEL_TOKEN || undefined,
      });
    },
  },
};

const selectedProviders = () => {
  const argIdx = process.argv.indexOf("--provider");
  const fromArg = argIdx === -1 ? undefined : process.argv[argIdx + 1];
  const raw = fromArg ?? process.env.SBOX_LIVE;
  if (!raw) {
    return Object.keys(PROVIDERS);
  }
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
};

const { createSandboxClient } = await import(join(dist, "index.js"));
const tagPrefix = process.env.SBOX_LIVE_TAG_PREFIX || "";

let errors = 0;
for (const name of selectedProviders()) {
  const entry = PROVIDERS[name];
  if (!entry) {
    console.warn(`[cleanup:${name}] unknown provider; skipping`);
    continue;
  }
  if (!entry.hasCreds()) {
    console.log(`[cleanup:${name}] credentials not set; skipping`);
    continue;
  }

  const provider = await entry.make();
  const client = createSandboxClient({ provider, telemetry: false });
  let scanned = 0;
  let destroyed = 0;
  try {
    for await (const info of client.list()) {
      scanned += 1;
      if (
        !Object.hasOwn(info.metadata, "sbox-conformance") ||
        info.state === "destroyed"
      ) {
        continue;
      }
      const tag = info.metadata["sbox-conformance"];
      // In CI the run tags its sandboxes `gh<run id>-<id>`; only touch those so
      // a developer's concurrent local live run is left alone.
      if (tagPrefix && !String(tag).startsWith(`${tagPrefix}-`)) {
        continue;
      }
      try {
        const sb = await client.connect(info.id);
        await sb.destroy();
        destroyed += 1;
        console.log(
          `[cleanup:${name}] destroyed ${info.id} (sbox-conformance=${tag})`
        );
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error
            ? error.code
            : undefined;
        if (code === "NotFound") {
          continue;
        }
        errors += 1;
        console.error(`[cleanup:${name}] failed to destroy ${info.id}:`, error);
      }
    }
    console.log(
      `[cleanup:${name}] done (scanned=${scanned}, destroyed=${destroyed})`
    );
  } catch (error) {
    errors += 1;
    console.error(`[cleanup:${name}] list failed:`, error);
  } finally {
    await client.dispose();
  }
}

if (errors > 0) {
  process.exitCode = 1;
}
