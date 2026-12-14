# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

- **Security (patch): Blaxel credentials are now per provider.** The Blaxel adapter configured `@blaxel/core` through that SDK's process-wide login, so two `blaxel()` providers with different API keys in one process shared whichever key was configured last, and one provider's calls could act on the other's Blaxel account. Every `blaxel()` provider now builds its own client and sends its own key and workspace on every request (create, connect, list, exec, files, ports, snapshots, volumes, templates, destroy, and the requests to the sandbox itself, including streams and background polls). It never calls `initialize()` and never writes the SDK's global settings. Affects the Blaxel adapter in every release up to and including 0.2.9; upgrade if a process ever holds more than one Blaxel key. Single-key use is unchanged.
  - `blaxel({ workspace })` without an API key (option or `BL_API_KEY`) no longer re-points the process-wide login: it must name that login's workspace, or it fails with `Unauthorized`.
  - On `raw()`, the Blaxel members that only the SDK's process-wide client can serve (`previews`, `sessions`, `schedules`, `snapshots`, `delete()`, `fork()`, `archive()`, `unarchive()`) reject with `NotSupported` for a provider that holds an API key, including a key read from `BL_API_KEY`. Use the handle's ports, snapshots, `fork()`, `stop()` and `destroy()`, or `@blaxel/core` directly with its own login. `raw().fs`, `.process` and `.fetch()` use the provider's credentials.
  - `SnapshotRef.raw` and `VolumeInfo.raw` are now the plain API records instead of `@blaxel/core` class instances.
- Beam: a `beam()` provider with no token now fails with `Unauthorized` instead of using the token another `beam()` provider bound in the same process. `@beamcloud/beam-js` still supports one token per process (see the Beam adapter page).
- Fixed `npm install sbox-sdk` failing with `ERESOLVE` on npm 10 and 11 (affects 0.1.0–0.2.5). The optional peer `@openai/agents` is now `^0.3.3 || >=0.12.0`, so it overlaps the `@openai/agents ^0.3.3` optional peer of `@cloudflare/sandbox@0.12`. `sbox-sdk/openai` still needs `@openai/agents` >=0.12 and now throws a clear upgrade error on older versions. Workaround for the affected versions: `npm install sbox-sdk --legacy-peer-deps`.
- CI: pack the package and install the tarball into fresh npm projects (alone, with `@openai/agents`, with `@cloudflare/sandbox`) on npm 10 and 11.
- Telemetry disclosure in the READMEs and docs; GeoIP enrichment is disabled on every event; a one-line notice prints on the first send (skipped when `CI` is set to a true-ish value, silenced everywhere with `SBOX_TELEMETRY_QUIET=1`).
- Fixed broken docs links, added a `/docs/*` redirect, and moved docs references to https://www.sbox-sdk.dev.
- Added CONTRIBUTING, SECURITY, a code of conduct, issue and PR templates.
- Fixed tail-streamed `kill()` (by run id, on the handle, and after `spawn()`) being silently dropped when it arrived before the in-sandbox wrapper had recorded its pid; it now waits for the wrapper to boot, then signals it.
- Runloop and CodeSandbox deprecation notices now say the adapters "will be removed in a future minor release" instead of naming 0.2.0.

## 0.2.4 (2026-12-05)

- Added the Rivet agentOS, Styne and Agent37 adapters.
- Tail-based live streaming for providers whose exec is buffered (Fly, Freestyle and others).
- `exec` results report `durationMs`; telemetry events carry richer, non-secret create-request shape.
- Docs site: fixed a graph hydration error and added create-contract flags to the capability matrix.

## 0.2.3 (2026-12-05)

- Added the Maritime, boxd, Archil, Luxor, Buddy, Baseten, Microsandbox, Boat and Instabox adapters.
- Core: providers declare idempotency, supported spec fields, limits and size presets.
- Upstash Box: support TTL-bound ephemeral boxes.
- Docs site: official provider brand marks.

## 0.2.2 (2026-12-01)

- `sbox-sdk/cloud`: tag requests with an end-customer id.

## 0.2.1 (2026-12-01)

- Added the Upstash Box adapter.

## 0.2.0 (2026-12-01)

- Added `sbox-sdk/router` (route `create()` across providers) and the `sbox-sdk/cloud` gateway client and protocol.

## 0.1.0 (2026-11-22)

- Renewal release: adapters brought up to date with current provider SDKs, truthful capability tables, shared conformance suite, templates, PTY, volumes, egress policy, lifecycle and the AI agent-tools layer (Vercel AI SDK, Mastra, OpenAI Agents, Anthropic, LangChain).
- Cloudflare, CodeSandbox and Runloop adapters deprecated (still shipped); CodeSandbox sandboxes moved to Together Sandbox and Runloop ended support.
- npm publishing switched to OIDC trusted publishing.
- Breaking changes from 0.0.x: see the [0.1 migration guide](https://www.sbox-sdk.dev/general/migration-0-1).

## 0.0.4 (2026-07-07)

- Added anonymous, opt-out SDK telemetry (PostHog).
- Docs site: analytics and AI-assisted search.
- Release workflow path filters; CI fixes.

## 0.0.3 (2026-07-01)

- First tagged release: the unified `Sandbox` / `SandboxClient` interface, the initial adapters, and the docs site.
