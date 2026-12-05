# Baseten adapter evidence

Checked against published `@basetenlabs/sandbox@0.5.0` and its generated
`@basetenlabs/client@0.5.0` declarations and implementation, plus the current
[overview](https://docs.baseten.co/sandboxes/overview.md),
[commands](https://docs.baseten.co/sandboxes/run-commands.md),
[configuration](https://docs.baseten.co/sandboxes/configure.md),
[lifecycle](https://docs.baseten.co/sandboxes/lifecycle.md),
[previews](https://docs.baseten.co/sandboxes/previews.md),
[images](https://docs.baseten.co/sandboxes/manage-images.md), and
[metrics API](https://docs.baseten.co/reference/management-api/sandboxes/get-sandbox-metrics.md)
documentation on 2026-12-02.

The SDK is experimental and requires Node 22+. Its published types supply all
adapter call shapes; no replacement vendor interfaces or `as unknown as` casts
are used. Unlike the issue's initial proposal, this release includes
`process.execStream`, native stdin endpoints, binary file APIs and file watches.
Metrics are available through the SDK's generated management client.

The adapter always passes `CallContext.fetch` into the SDK. That preserves
transport injection and bypasses the optional undici loader. Real-SDK probes
exercise default Node fetch against a loopback HTTP server, and the recommended
undici 8 path on Node 26. An exploratory undici 7.24.4 probe on Node 26 returned
an empty Content-Type header rather than the third-party TypeError cited in
issue #16; neither behavior affects the injected-fetch adapter path.

## Reproducible checks

From `packages/sbox-sdk`:

```sh
pnpm build
pnpm types
pnpm exec vitest run src/baseten
pnpm test
pnpm gen:capabilities
node scripts/gen-capabilities.mjs --check
```

From the repository root, run `pnpm types`, and scope `oxfmt --check` and
`oxlint` to the changed files. If the local cache has an esbuild host/binary
mismatch, set `ESBUILD_BINARY_PATH` to an isolated binary matching the host's
reported version. This implementation used 0.27.7 on darwin-arm64; no dependency
was changed to repair the cache.

- `baseten.test.ts` replaces the vendor module with SDK-typed operations over
  the memory provider's MiniShell. It runs all 35 shared conformance checks with
  `live: true` offline, including binary files and deletion, plus mapping,
  idempotency, preview privacy, metrics, templates and volume edge tests.
- `transport.test.ts` uses the actual published SDK with a rejecting injected
  transport and a loopback server. It checks 201/202 create/delete responses,
  token exchange and team selection, multipage filtering, NDJSON stream/exit
  handling, separate partial stdout/stderr, timeout units, small binary upload,
  6 MiB chunked upload/download, file-watch events, truncated-stream errors and
  real SDK error normalization.
- Real-SDK probes skip on Node 20, where the optional SDK is outside its engine
  range. The offline adapter/conformance tests still run there. Both sets run
  on Node 22 and Node 26.

## Limits of the evidence

No cloud resources, credentials or paid live runs were used. Deployment timing,
actual preview traffic and private browser WebSockets, real regional volume
mounts, account quotas, cloud metrics and cloud image builds remain unverified.
`previewBrowserAuth` is false until private browser WebSockets are confirmed.
Creation can return a still-deploying sandbox; inspect live status before
running commands. Baseten deletion and volume detach are asynchronous.

The HTTP proxy is bypassable, so restrictive core egress policies are rejected.
Explicit pause/stop, PTY, snapshots, GPU, per-command users, named vault secrets,
custom CPU settings absent from SDK 0.5.0, and other unsupported spec values are
rejected rather than silently ignored. Template resource defaults and startup
hooks are rejected; Dockerfile builds preserve the complete source. Repository
names persist a cache-hash suffix; the returned image ID and full cache key are
the supported persistent lookup keys, not the original human alias.

The package version changes only in source, from main's 0.2.2 to 0.2.3.
