# Archil adapter verification

Verified against `disk@1.15.1` and `@archildata/api-types@0.0.98` on 2026-12-01. Issue: https://github.com/Vivek-k3/sbox-sdk/issues/10.

## API evidence

- The installed `disk/dist/index.d.mts` and `archil-CenIy1WD.d.mts` supply all client, sandbox, process, file, image, network and disk types. The adapter lazily imports a per-provider `Archil` client rather than mutating the module-level client.
- `Sandbox.run()` returns a process with a binary `output` iterator carrying a `stream` discriminator. Independent streaming UTF-8 decoders keep stdout and stderr separate. `wait()` supplies the exit code; missing codes reject. `sendInput`, `closeStdin`, `resize`, `kill` and `attach` exist in these declarations.
- `Sandbox.files.uploadFile(source, path)` and `downloadFile(path, writer)` are native binary transfer methods. There is no separate native stat/list/rename API for the guest filesystem.
- The installed implementation of `Sandboxes.list()` follows cursor pages of 100 items and aggregates the results. An offline test runs that real SDK method against two typed control-plane responses and verifies cursor forwarding. Adapter tests separately check filtering and limits over the aggregate.
- `Disks.list()` follows pages; `listPage({ limit: 1 })` is used for non-creating verification.
- Image preparation is supported through `images.build()` and `images.get()`. No image labels, aliases, list, delete, or Dockerfile endpoint exists in this SDK. The adapter declares image preparation **emulated**, keeps aliases/cache keys only for its instance, and supports durable lookup by image ID. This is an explicit limitation relative to the brief's account-tagged cache requirement; no account-tagging capability is claimed.
- Standalone snapshots and SSH credentials cannot be represented by the SDK. Checkpoints remain tied to a sandbox; the documented SSH command provisions OpenSSH and relays its transport through the process API.

Current provider documentation consulted:

- https://docs.archil.com/compute/sandboxes/introduction.md
- https://docs.archil.com/compute/sandboxes/firewall.md
- https://docs.archil.com/compute/sandboxes/images.md
- https://docs.archil.com/compute/sandboxes/ssh-and-ports.md
- https://docs.archil.com/api-reference/sandboxes/list-sandboxes.md

The documentation and SDK differ on some defaults and the list endpoint's pagination fields. The adapter explicitly selects `node:24-bookworm` and relies on the installed SDK's verified pagination. Archil's TTL is a per-session limit, not an absolute lifetime across resumes; this difference is documented. Private routes require the `X-Archil-Token` header and cannot directly authenticate browser WebSockets.

## Checks

- SDK build: `pnpm --filter sbox-sdk build`.
- Workspace types: `pnpm types`, SDK and web both clean.
- Provider tests: `pnpm --filter sbox-sdk exec vitest run src/archil`, 28 passed, including all 38 offline conformance checks with `live: true` and OCI image preparation.
- Full SDK tests: `pnpm --filter sbox-sdk test`, 517 passed and 12 skipped across 36 passing files and one skipped file. No type errors.
- Generated capability data: regeneration followed by `node scripts/gen-capabilities.mjs --check` from the SDK package.
- Formatting and lint checked only for changed files with `oxfmt` and `oxlint`; no global fix command.

Vitest needed `ESBUILD_BINARY_PATH` pointing to an isolated, matching esbuild 0.27.7 binary in `/tmp`. The installed cache contained a 0.28.1 binary for the 0.27.7 host package. No lifecycle scripts were used to repair it. Dependency installation used `pnpm install --ignore-scripts`; existing peer warnings remain unrelated to Archil.

## Live limits and release scope

`ARCHIL_API_KEY` and `ARCHIL_REGION` were absent from the task environment. No credentials were requested and no cloud resources were created. Live conformance was not run because it provisions billable sandboxes and this task forbids paid resource creation. Live configuration uses the natural Archil environment variables and is ready for a separately authorized run.

The only version change is the source JSON patch `packages/sbox-sdk/package.json`, `0.2.1` to `0.2.2`. No release lifecycle, tag, release dispatch, publication or merge was performed. No sbox-platform repository was read or changed. No core SDK changes were necessary.
