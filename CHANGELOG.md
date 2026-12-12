# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

**Breaking — needs a minor bump (0.3.0).** The base-URL check below now also covers the env vars each vendored SDK reads, so setups that relied on an env-injected `http://` URL to a non-loopback host now throw instead of silently sending credentials. Opt-outs: `allowInsecureBaseUrl: true` in code, or `SBOX_ALLOW_INSECURE_BASE_URL=1` for the CLI.

### Security

- Adapters and `cloud()` now reject cleartext `http://` base URLs that would carry provider credentials. `http:` is allowed only for loopback hosts (`localhost`, `127.0.0.0/8`, `::1`, including `localhost.`/`::ffff:127.0.0.1` spellings); anything else throws a `Validation` `SandboxError`. Escape hatch: pass `allowInsecureBaseUrl: true` in code, or set `SBOX_ALLOW_INSECURE_BASE_URL=1` for the `sbox` CLI (an env var cannot disable the check inside library code). The check also validates the base-URL env vars each vendored SDK falls back to: `E2B_API_URL`, `E2B_SANDBOX_URL`, `E2B_VOLUME_API_URL` (E2B), `DAYTONA_V0_API_URL` (Daytona), `RUNLOOP_BASE_URL` (Runloop), `CSB_BASE_URL` (CodeSandbox), `INSTABOX_API_URL` (Instabox), `SUPERSERVE_BASE_URL` (Superserve), `UPSTASH_BOX_BASE_URL` (Upstash Box), `TOGETHER_BASE_URL` (Together), `BOXD_BASE_URL`/`BOXD_API_URL` (boxd), `MARITIME_API_URL` (Maritime), `MODAL_SERVER_URL` (Modal — a comma-separated failover list; every entry is validated), `LUXOR_API_ENDPOINT`/`LUXOR_API_URL`/`TENKI_API_ENDPOINT`/`TENKI_API_URL`/`LUXOR_SANDBOX_GATEWAY_URL`/`TENKI_SANDBOX_GATEWAY_URL`/`LUXOR_CLOUD_API_URL`/`TENKI_CLOUD_API_URL` (Luxor; the winning value in the SDK's precedence order), and `BL_API_URL`/`BL_RUN_URL` (Blaxel).
- The CLI sanitizes provider- and server-supplied strings before printing them (`doctor`, `verify`, `list`, error messages, template build logs): ANSI CSI/OSC/DCS sequences, C0/C1 controls (except `\n`/`\t`) and Unicode bidi overrides are stripped. Raw `sbox exec` stdout/stderr is untouched.
- `templates build` never uploads secret-shaped paths (`.env`, `.env.*`, `.envrc`, `*.pem`, `*.key`, `id_*`, `.git`) at any depth, applies real `.dockerignore` glob semantics (`*`, `**`, `!` negation) instead of exact-name matches, and prints what it excluded. Commit-safe env templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`) are deliberately not treated as secrets.
- Docs: CLI examples now say `npx sbox-sdk` instead of `npx sbox`; `sbox` is an unrelated npm package.
- Calling `together()`, `baseten()` or `daytona()` without options now throws a proper `SandboxError` (`Unauthorized`, naming the missing env var) instead of a `TypeError`.
- `blaxel()` gains `baseUrl` (mapped to the SDK's `proxy` config: `${baseUrl}/api` + `${baseUrl}/run`) and `allowInsecureBaseUrl` options. `luxor()` validates `gatewayAddress`.
- Fixed a codesandbox regression: the adapter passed `baseUrl: undefined` to `new CodeSandbox()`, which blanked the vendored SDK's inferred default (its `createApiClient` spreads `...config` over the computed value), sending every request to a relative URL.

- Fixed `npm install sbox-sdk` failing with `ERESOLVE` on npm 10 and 11 (affects 0.1.0–0.2.5). The optional peer `@openai/agents` is now `^0.3.3 || >=0.12.0`, so it overlaps the `@openai/agents ^0.3.3` optional peer of `@cloudflare/sandbox@0.12`. `sbox-sdk/openai` still needs `@openai/agents` >=0.12 and now throws a clear upgrade error on older versions. Workaround for the affected versions: `npm install sbox-sdk --legacy-peer-deps`.
- CI: pack the package and install the tarball into fresh npm projects (alone, with `@openai/agents`, with `@cloudflare/sandbox`) on npm 10 and 11.
- Telemetry disclosure in the READMEs and docs; GeoIP enrichment is disabled on every event; a one-line notice prints on the first send (skipped when `CI` is set to a true-ish value, silenced everywhere with `SBOX_TELEMETRY_QUIET=1`).
- Fixed broken docs links, added a `/docs/*` redirect, and moved docs references to https://www.sbox-sdk.dev.
- Added CONTRIBUTING, SECURITY, a code of conduct, issue and PR templates.
- Fixed tail-streamed `kill()` (by run id, on the handle, and after `spawn()`) being silently dropped when it arrived before the in-sandbox wrapper had recorded its pid; it now waits for the wrapper to boot, then signals it.
- Runloop and CodeSandbox deprecation notices now say the adapters "will be removed in a future minor release" instead of naming 0.2.0.
- Blaxel: the per-sandbox data-plane URL (including a forced `BL_SANDBOX_<NAME>_URL` / `BL_SANDBOXES_<NAME>_URL` from the environment, a project `.env` or `blaxel.toml`) is checked before any process or filesystem call can carry the workspace token.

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
