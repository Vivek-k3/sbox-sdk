# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

### Security

- Fixed `sandbox.ports.fetch(port, path, init)` fetching an arbitrary URL with preview credentials attached. A `path` starting with `//` (scheme-relative) or a full URL escaped the preview's origin while the SDK still attached the preview auth headers or token — an SSRF / open-proxy for any app passing user-influenced paths. `path` must now start with a single `/`; backslashes and control characters are rejected, and the resolved URL is asserted to be on the preview's origin before credentials are attached. On path-routed previews the path joins under the preview's own path prefix and `..` cannot climb above it, so credentials are only sent to the preview's own origin and path — including across redirects, which are followed manually and never into a different origin or a path outside the prefix (custom auth headers are forwarded by `fetch` on cross-origin redirects, so they would otherwise leak). Applies to the core facade fallback and to adapter `proxyFetch` implementations (agent37, aws-lambda, blaxel, boat, cloudflare, docker, e2b, fly, styne).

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
