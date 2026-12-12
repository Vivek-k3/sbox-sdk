# Changelog

Reconstructed from git tags and commit history. Releases are cut automatically when a
merge to `main` changes the package or its build config (see
[`releases.yaml`](./.github/workflows/releases.yaml)), so patch versions can be small. The project is alpha (`0.x`):
minor versions may contain breaking changes.

## Unreleased

### Security

- **The approval policy now fails closed.** An action that resolves to `ask` with no `onApprovalRequest` configured is denied and never runs; the model gets the tool error "This action needs approval, and no approver is configured." Previously the AI SDK, LangChain, Mastra and Anthropic adapters ran it, so `destructive: "ask"` without an approver let `sbox_fs_remove` and `sbox_lifecycle destroy` through, contrary to the docs. A one-time console warning now prints at tool-set creation when `ask` is in effect without an approver. OpenAI Agents is unchanged (its native `needsApproval` interruption already paused).
- **New `privileged` risk class** for actions that weaken the sandbox's isolation or extend its cost, defaulting to `ask`: `sbox_expose_port`, `sbox_set_egress` with `allow-all` or `allow-list` (`block-all` stays `mutating`), and `sbox_lifecycle` `setTimeout` above the new `policy.limits.maxTtlMs` (default one hour). Before, all of these were allowed by default, so a prompt-injected model on a `block-all` sandbox could open egress, expose a port and set a year-long TTL.
- `sbox_exec` and `sbox_run_code` stay `mutating`. They are not classified by command text, so `destructive: "deny"` does not restrict what they run; the sandbox (egress policy, no secrets inside, short TTL) is the boundary. The docs now say so.
- `policy.limits.maxTtlMs` is a per-call cap: repeated `setTimeout` calls can still extend a sandbox. Use the provider's maximum sandbox lifetime for a hard limit.
- Audit records now carry a `reason` (`policy-allow`, `policy-deny`, `approver-approved`, `approver-denied`, `no-approver`, `approver-error`, `approver-timeout`, `native-approval`), and `risk` can be `privileged`.
- An `onApprovalRequest` that throws or rejects now denies the call with an audit record (reason `approver-error`) instead of escaping. New optional `policy.approvalTimeoutMs` (no default) denies an unanswered approval with reason `approver-timeout`.
- **AI SDK v7 `toolApproval()` users:** build the tools with `nativeApproval: true` (`toAISDKTools(sandbox, { nativeApproval: true })` or `aiSdk({ nativeApproval: true })`). Otherwise `execute` asks `onApprovalRequest` again after the human approved, and with none configured denies the call. With `nativeApproval`, `ask` reaching `execute` counts as approved; `deny` still denies.
- Fixed tool calls failing on OpenAI strict-mode `null`s. OpenAI sends `null` for omitted optional fields (`{ mode: "block-all", domains: null, cidrs: null }`), which made `sbox_set_egress` approval checks throw and end the run with `ToolCallError: Failed to run function tools` (and `sbox_lifecycle` with `ttlMs: null`). Every tool now treats top-level `null` fields as absent, and risk classification never throws.
- Docs, README and `SKILL.md` describe the real behaviour and show an approver in their snippets.

**Migration.** If you relied on `ask` without an approver running the action, add an approver (`policy.onApprovalRequest`) or set the category to allow (`policy.defaults.destructive: "allow"`, `policy.defaults.privileged: "allow"`). If a flow now stops at `sbox_expose_port`, `sbox_set_egress` or a long `setTimeout`, those are `privileged`: approve them through your approver, raise `policy.limits.maxTtlMs`, or allow the category. Code that exhaustively switches on `Risk` needs a `privileged` case.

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
