# Cloudflare Worker Example (`@cloudflare/sandbox` 1.0)

Minimal Cloudflare Worker wiring `sbox-sdk/cloudflare` against `@cloudflare/sandbox` 1.0 and native Durable Object Containers (`this.ctx.container`).

## Prerequisites

- Node.js >= 20
- Docker running locally (Wrangler builds `./Dockerfile` when deploying or running `wrangler dev`)
- A Cloudflare account with **Workers Paid** and **Containers** enabled

## Files

- [`Dockerfile`](./Dockerfile): `node:24-trixie-slim` with `ca-certificates` and `/usr/local/bin/sandbox-shim` copied from `docker.io/cloudflare/sandbox:1.0.3`.
- [`wrangler.jsonc`](./wrangler.jsonc): enables `nodejs_compat`, configures `containers` with `"scheduling_policy": "durable_object"`, binds `env.Sandbox`, and declares SQLite Durable Object storage.
- [`src/index.ts`](./src/index.ts): re-exports `Sandbox`, `Outbound`, and `DirectoryBackupGateway` from `sbox-sdk/cloudflare/worker`, wires `handlePreviewRequest`, and exposes `/run` and `/conformance`.

## Setup

```bash
npm install
npx wrangler types
```

## Run locally

```bash
npm run dev
# In another terminal:
curl -X POST http://localhost:8787/run
```

## Deploy and live-verify

`sbox-sdk`'s Node live suite skips Cloudflare because `env.Sandbox` only exists inside a deployed or local Wrangler Worker runtime. Use `/conformance` in this Worker to run the full `sbox-sdk/conformance` suite live:

```bash
npm run deploy
# Replace with the workers.dev URL printed by `wrangler deploy`:
curl -X POST https://sbox-cloudflare-worker.<your-subdomain>.workers.dev/run
curl -X POST https://sbox-cloudflare-worker.<your-subdomain>.workers.dev/conformance
```

`/conformance` runs `runConformance(cloudflare({ binding: env.Sandbox, previewOrigin }), { live: true, workdir: "/workspace" })` and returns HTTP `200` with the full `ConformanceReport` when every check passes.

## Optional configuration

- **R2 Directory Backups:** uncomment `r2_buckets` in `wrangler.jsonc`, create the bucket (`npx wrangler r2 bucket create sbox-cloudflare-backups`), and pass `backupBucket: "BACKUP_BUCKET"` to `cloudflare(...)`. Otherwise `snapshots` use native `container.snapshotContainer()`.
- **Origin-isolated custom preview domain:** configure a wildcard DNS record + route on your zone and pass `previewDomain: "previews.example.com"` to both `cloudflare(...)` and `handlePreviewRequest(...)`.
