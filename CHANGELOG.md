# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

- **Cloudflare: `@cloudflare/sandbox` 1.0 support (breaking for 0.12 users of `cloudflare()`).** `sbox-sdk/cloudflare` now targets `@cloudflare/sandbox` 1.0 (native Durable Object Containers; re-export `Sandbox`, `Outbound` and `DirectoryBackupGateway` from `sbox-sdk/cloudflare/worker`). On 0.12, `cloudflare()` still detects it, switches its runtime capabilities/flags to the 0.12 set (`codeInterpreter`, contexts and `files.watch` keep working) and warns once, **but its TypeScript types now describe 1.0**: those features are typed `unsupported` and no longer compile, and `raw` is a union. Use `cloudflareV0()` (deprecated; 0.12 gets fixes only until 2026-12-31) for full 0.12 types. `client.capabilities` is frozen before detection and reports the 1.0 table; `sandbox.capabilities` is accurate.
- Cloudflare previews: `handlePreviewRequest` keeps method, body and headers (POST/PUT and WebSockets work). Subdomain preview hosts are now `<port>-<label>[-<token>]` with a reversible base32 `<label>` (UUID and mixed-case ids work, public/private hosts are unambiguous, and ids that would exceed the 63-character DNS label are rejected at `ports.expose()`); private path previews set a path-scoped `HttpOnly` cookie after the first `?token=`, and strip the token, that cookie and the token in `Referer` before forwarding; subdomain previews strip tokens from any private preview authority under `previewDomain` in `Host`, `Origin`, `Referer`, `Sec-WebSocket-Origin`, `X-Forwarded-Host` and `Forwarded` (dropping unrewritable `Referer`s), so apps see a token-less `Origin` and `Host`, and map reflected `Access-Control-Allow-Origin` values back to the browser's real origin. `Authorization: Bearer` no longer authenticates a preview. The default `previewOrigin` serves sandbox content from the Worker's origin: prefer `previewDomain`.
- Cloudflare egress fails closed: applying egress rules to a running container without an exported `Outbound` now throws instead of silently doing nothing. `egressControl` is HTTP/S hostname filtering only; raw TCP/UDP is not blocked at runtime. `Outbound` no longer follows redirects.
- Cloudflare: `fork()` uses the Durable Object's persisted config (a `connect()` handle no longer forks into an open-internet child); backup snapshot refs are validated (UUID id, `dir` under `snapshotDir`) and use the configured R2 binding and prefix; unknown kill signals throw instead of becoming `SIGTERM`; Durable Object setup is single-flight.
- The Cloudflare example Worker now requires a bearer token (`DEMO_TOKEN`) and is part of the pnpm workspace, so `pnpm types` type-checks it. Consumers of `sbox-sdk/cloudflare/worker` need `wrangler types` or `@cloudflare/workers-types`.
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
