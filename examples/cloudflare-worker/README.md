# Cloudflare Worker Example (`@cloudflare/sandbox` 1.0)

Minimal Cloudflare Worker wiring `sbox-sdk/cloudflare` against `@cloudflare/sandbox` 1.0 and native Durable Object Containers (`this.ctx.container`).

> **Demo only.** Every route except sandbox previews requires `Authorization: Bearer <DEMO_TOKEN>`, and the Worker refuses all requests until the `DEMO_TOKEN` secret is set. That is a placeholder, not an auth system: add your own authentication and per-user authorization before reusing any of this, because anyone holding the token can run arbitrary commands in your containers. The demo also uses `previewOrigin`, which serves sandbox content from the Worker's own origin; use a wildcard `previewDomain` in production.

## Prerequisites

- Node.js >= 20
- Docker running locally (Wrangler builds `./Dockerfile` when deploying or running `wrangler dev`)
- A Cloudflare account with **Workers Paid** and **Containers** enabled

## Files

- [`Dockerfile`](./Dockerfile): `node:24-trixie-slim` with `ca-certificates` and `/usr/local/bin/sandbox-shim` copied from `docker.io/cloudflare/sandbox:1.0.3`.
- [`wrangler.jsonc`](./wrangler.jsonc): enables `nodejs_compat`, configures `containers` with `"scheduling_policy": "durable_object"`, binds `env.Sandbox`, and declares SQLite Durable Object storage.
- [`src/index.ts`](./src/index.ts): re-exports `Sandbox`, `Outbound`, and `DirectoryBackupGateway` from `sbox-sdk/cloudflare/worker`, wires `handlePreviewRequest`, checks the bearer token, and exposes `/run` and `/conformance`.

This example is part of the monorepo's pnpm workspace (`sbox-sdk` resolves to the local package), and `pnpm types` type-checks it. If you copy it out of the repo, replace `"sbox-sdk": "workspace:*"` in `package.json` with a published version.

## Setup

```bash
npm install
npm run cf-typegen        # wrangler types
```

## Run locally

```bash
echo 'DEMO_TOKEN=local-dev-token' > .dev.vars   # git-ignored; never commit real secrets
npm run dev
# In another terminal:
curl -X POST -H "Authorization: Bearer local-dev-token" http://localhost:8787/run
```

## Deploy and live-verify

`sbox-sdk`'s Node live suite skips Cloudflare because `env.Sandbox` only exists inside a deployed or local Wrangler Worker runtime. Use `/conformance` in this Worker to run the full `sbox-sdk/conformance` suite live:

```bash
npx wrangler secret put DEMO_TOKEN
npm run deploy
# Replace with the workers.dev URL printed by `wrangler deploy`:
curl -X POST -H "Authorization: Bearer $DEMO_TOKEN" https://sbox-cloudflare-worker.<your-subdomain>.workers.dev/run
curl -X POST -H "Authorization: Bearer $DEMO_TOKEN" https://sbox-cloudflare-worker.<your-subdomain>.workers.dev/conformance
```

`/conformance` runs `runConformance(cloudflare({ binding: env.Sandbox, previewOrigin }), { live: true, workdir: "/workspace" })` and returns HTTP `200` with the full `ConformanceReport` when every check passes.

## Optional configuration

- **R2 Directory Backups:** uncomment `r2_buckets` in `wrangler.jsonc`, create the bucket (`npx wrangler r2 bucket create sbox-cloudflare-backups`), and pass `backupBucket: "BACKUP_BUCKET"` to `cloudflare(...)`. Otherwise `snapshots` use native `container.snapshotContainer()`.
- **Origin-isolated custom preview domain:** configure a wildcard DNS record + route on your zone and pass `previewDomain: "previews.example.com"` to both `cloudflare(...)` and `handlePreviewRequest(...)`.
