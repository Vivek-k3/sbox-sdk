# Maritime adapter verification

Verified on 2026-12-05 from an isolated `feat/maritime-adapter` checkout based on `origin/main` at `6f35887`. Source package version changes from 0.2.2 to 0.2.3. No release, tag, publishing, merge, platform edit or paid resource creation occurred.

## Contract evidence

Read issue #19 and the full adapter brief, plus the official [short-lived VM docs](https://maritime.sh/docs/ephemeral-sandboxes.md), [SDK docs](https://maritime.sh/docs/sdk.md), [limits](https://maritime.sh/docs/limits.md), [API docs](https://maritime.sh/docs/api.md), [images](https://maritime.sh/docs/images.md) and [OpenAPI](https://api.maritime.sh/openapi.json). Published `maritime-sdk@0.13.0` declarations and implementation were inspected directly from its npm tarball.

The native SDK was chosen for cursor listing, binary files, watches, lifecycle controls, Python contexts, snapshots and account template builds. Fifteen capabilities are native, streaming is emulated by polling cancellable native background commands, and ten remain unsupported. Native foreground streaming does not expose an early command ID for reliable cancellation. Interactive stdin is unavailable, and native terminal close events lack exit codes.

Idle timeout maps to whole minutes 1–60. `maxAgeMs` and `ttlMs` are rejected because Maritime restarts its running-time budget after resume. Provider `timeLimitMinutes` explicitly exposes that budget, 5–1440 whole minutes; `setTimeout` restarts it without changing idle timeout. Pause and saved snapshots retain memory according to the native SDK contract. Private previews use query tokens. Template provenance uses the complete core cache key in a reserved Dockerfile comment, including public-image builds converted to Dockerfiles.

## Completed gates

- SDK build and root `pnpm types`, including web types: passed.
- Full SDK suite: 551 passed, 13 skipped; 37 test files passed, two skipped; no type errors.
- Maritime target suite: 58 passed, one explicitly gated live template check skipped, including three unmocked published-SDK transport/schema probes.
- Full offline `runConformance({ live: true })`: 38 checks passed, including the 5 MB binary round trip. The typed SDK mock keeps published serializers/decoders and substitutes a MiniShell-backed offline transport.
- Target suite on Node 20.10.0 and 22.23.2: 58 passed and the live template check skipped on each. Default runtime was Node 26.5.0. The SDK declares Node >=18; mapped adapter APIs preserve the library's Node 20.10 minimum. Raw terminal use requires a global WebSocket, normally Node 22+.
- Scoped oxlint, oxfmt check, `git diff --check`, generated capability freshness and frozen-lockfile installation: passed.
- Built adapter imported and CLI capabilities ran from an isolated copy without its optional Maritime peer installed. CLI caps and doctor also passed with the peer installed.

Vitest used `ESBUILD_BINARY_PATH=/tmp/archil-adapter-evidence/esbuild/package/bin/esbuild`; both this binary and Vite's esbuild JS dependency are 0.27.7. Broad hooks were bypassed only after explicit gates, avoiding checks of unrelated workspace content. No root fix ran.

Raw docs, published SDK tarball/declarations and command logs are retained locally under `/tmp/maritime-adapter-evidence/`, with final results in `*-final.log`, `target-final.log`, `format-check.log`, `frozen-lockfile.log` and `import.log`.

## Live limits

`MARITIME_API_KEY` was absent. No live suite was run. Account acceptance, real quotas/capacity, resource allocation, memory restoration, browser WebSocket upgrades, recursive watch delivery, remote template builds and cache-comment retention need authenticated live verification. Offline probes establish SDK calls and schemas, not service behavior. No core changes were required.

Review follow-ups preserve structured validation errors over timeout-like text, retain the original timeout for late readers, validate native network policies and model timeout-extension deadlines. Omitted `timeLimitMinutes` remains valid in the fake because the official API defaults it to 1440. A separate template build/boot/delete check requires `MARITIME_API_KEY`, `SBOX_LIVE=maritime` and `MARITIME_LIVE_TEMPLATES=1`; its disabled path was verified without creating resources.
