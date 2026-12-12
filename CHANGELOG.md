# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

- Faster `npm install sbox-sdk`: 35 optional provider SDKs were declared in `peerDependencies`, and npm fetches a packument for every declared peer even when it is optional (43 registry requests, 12–31 s on a cold cache for a package with no dependencies). They are now declared in `peerDependenciesMeta` only, so the same install makes 8 requests and takes about 3 s; pnpm and bun were already fast. pnpm still links a meta-only optional peer, so provider types and lazy imports resolve under strict pnpm. Three peers keep an enforced range because the registry's latest major is unsupported (`@cloudflare/sandbox` 0.12, `@basetenlabs/sandbox` 0.5, `ai` 5 or 6). Behavior change: npm no longer fails with `ERESOLVE`, and no longer warns, when an installed provider SDK is outside the range sbox-sdk was tested with. The installation page lists the tested range per adapter, `sbox doctor <provider>` checks the installed version offline, and each adapter warns once when a loaded SDK is outside that range. `@aws-sdk/client-s3`, lazily imported by the AWS Lambda adapter, is now declared as an optional peer so strict pnpm can resolve it.
- CI: the npm install smoke test fails if installing the packed tarball makes more than 12 registry requests, and a unit test (`install-weight.test.ts`) fails if a provider SDK is added to `peerDependencies` or imported without a `peerDependenciesMeta` entry.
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
