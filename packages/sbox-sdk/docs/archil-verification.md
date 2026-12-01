# Archil adapter verification

Verified against `disk@1.15.1` and `@archildata/api-types@0.0.98` on 2026-12-02. Issue: https://github.com/Vivek-k3/sbox-sdk/issues/10.

## API evidence

- The installed `disk/dist/index.d.mts` and `archil-CenIy1WD.d.mts` supply all client, sandbox, process, file, image, network and disk types. The adapter lazily imports a per-provider `Archil` client rather than mutating the module-level client.
- `Sandbox.run()` returns a process with a binary `output` iterator carrying a `stream` discriminator. Independent streaming UTF-8 decoders keep stdout and stderr separate. `wait()` supplies the exit code; missing codes reject. `sendInput`, `closeStdin`, `resize`, `kill` and `attach` exist in these declarations.
- `Sandbox.files.uploadFile(source, path)` and `downloadFile(path, writer)` are native binary transfer methods. There is no separate native stat/list/rename API for the guest filesystem.
- The installed implementation of `Sandboxes.list()` follows cursor pages of 100 items and aggregates the results. An offline test runs that real SDK method against two typed control-plane responses and verifies cursor forwarding. Adapter tests separately check filtering and limits over the aggregate.
- `Disks.list()` follows pages; `listPage({ limit: 1 })` is used for non-creating verification.
- Image preparation is supported through `images.build()` and `images.get()`. No image labels, aliases, list, delete, or Dockerfile endpoint exists in this SDK. The adapter declares image preparation **emulated**, keeps aliases/cache keys only for its instance, and supports durable lookup by image ID. This is an explicit limitation relative to the brief's account-tagged cache requirement; no account-tagging capability is claimed.
- `SandboxProcessStartOptions` has no abort signal. The adapter observes command signals, rejects pending consumers immediately, kills and disconnects any process that arrives after cancellation, and removes listeners on completion or failure. PID promises are created only when read. Settled process entries are evicted only if they still refer to that native attachment.
- Native get-or-create searches exact names through the client for the requested region. Ordinary creates still require a matching retry label to reuse a sandbox. Both retry lookups exclude deleting and deleted entries.
- Private port token mutations are serialized per handle and port, including unexpose. Queues for other ports remain independent and rejected mutations do not poison later calls.
- Template IDs, cache keys and names have separate maps. Native image IDs take precedence, then cache keys, then names. Since cache keys can also be 64 hex characters, an uncached ID checks the native API first and falls back to local keys only on NotFound. The core emits the terminal ready event.
- Standalone snapshots and SSH credentials cannot be represented by the SDK. Checkpoints remain tied to a sandbox; the documented SSH command provisions OpenSSH and relays its transport through the process API.

Current provider documentation consulted:

- https://docs.archil.com/compute/sandboxes/introduction.md
- https://docs.archil.com/compute/sandboxes/firewall.md
- https://docs.archil.com/compute/sandboxes/images.md
- https://docs.archil.com/compute/sandboxes/ssh-and-ports.md
- https://docs.archil.com/api-reference/sandboxes/list-sandboxes.md

The documentation and SDK differ on some defaults and the list endpoint's pagination fields. The adapter explicitly selects `node:24-bookworm` and relies on the installed SDK's verified pagination. Archil's TTL is a per-session limit, not an absolute lifetime across resumes; this difference is documented. Private routes require the `X-Archil-Token` header and cannot directly authenticate browser WebSockets.

## Checks

The review fix pass was tested on Node 26.5.0 and Node 20.20.2. Logs are saved in `/tmp/archil-review-fix-evidence/`.

- Failing before implementation, current runtime: 18 failed, 31 passed. Node 20: 18 failed, 30 passed, one skipped. Both runs expose the unread-PID unhandled rejection as well as cancellation, token rotation, native name reuse, deleting retry, domain merging, template identity and duplicate ready failures. See `failing-before-current.log` and `failing-before-node20.log`. These runs used the first 49-test regression batch saved as `regressions-before.ts`.
- The forced initial-miss/native-409 regression also fails when winner recovery is temporarily removed. See `conflict-recovery-mutation.log`. The provider source was restored after this mutation check.
- Provider tests: `pnpm --filter sbox-sdk exec vitest run src/archil/archil.test.ts`, 53 passed on the current runtime, 52 passed and one skipped on Node 20. This includes all 38 offline conformance checks with `live: true`. Only the installed real disk SDK pagination probe is skipped below Node 22.19; fake adapter/conformance coverage runs on Node 20.
- Full SDK tests: `pnpm --filter sbox-sdk test`, 546 passed and 12 skipped on the current runtime; 545 passed and 13 skipped on Node 20. No type errors. See `full-sdk-current.log` and `full-sdk-node20.log`.
- SDK build: `pnpm --filter sbox-sdk build`, `build.log`.
- Workspace types: `pnpm types --force`, SDK and web both clean, `root-types.log`.
- Changed-file `oxfmt --check`, `oxlint` and `git diff --check` pass. Generated capabilities remain unchanged and `gen-capabilities.mjs --check` passes.

Vitest uses `ESBUILD_BINARY_PATH=/tmp/archil-adapter-evidence/esbuild/package/bin/esbuild`, the matching esbuild 0.27.7 binary. Node 20 commands put `/Users/vivek.kornepalli/.npm/_npx/ebaba8b9e55fd0a9/node_modules/node/bin` first in `PATH`. No dependencies were installed and no dependency lifecycle scripts ran during this fix pass. The repository-wide pre-commit hook is skipped after explicit checks to preserve the excluded nested checkout.

## Live limits and release scope

No credentials were used in this fix pass. No credentials were requested and no cloud resources were created. Live conformance was not run because it provisions billable sandboxes and this task forbids paid resource creation. Live configuration uses the natural Archil environment variables and is ready for a separately authorized run.

The source package remains `0.2.3`, a patch over current main at `0.2.2`. Main was merged normally from `aa51e7fac1ff09e3eac00cce21a62ff3886b84aa` during the review pass. No release lifecycle, tag, release dispatch, publication or PR merge was performed. No sbox-platform repository was changed. All implementation changes are scoped to the Archil provider; no core SDK changes were necessary.
