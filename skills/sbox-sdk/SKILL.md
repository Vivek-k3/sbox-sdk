---
name: sbox-sdk
description: >-
  Set up and use sbox-sdk, the unified TypeScript SDK for agent sandboxes (E2B,
  Daytona, Vercel, Modal, Tensorlake, Superserve, Fly Sprites, Freestyle,
  Together, Upstash Box, Luxor, Blaxel, Beam, Railway, Northflank, Fly, AWS Lambda MicroVMs, local
  Together, Upstash Box, Baseten, Blaxel, Beam, Railway, Northflank, Fly, AWS Lambda MicroVMs, local
  Together, Upstash Box, Instabox, Blaxel, Beam, Railway, Northflank, Fly, AWS Lambda MicroVMs, local
  Docker, and a built-in in-memory provider). Covers installing the SDK plus an
  adapter, creating a sandbox client, running shell commands, reading/writing
  files, executing code, building templates from a Dockerfile, exposing ports
  (incl. browser-safe private previews), PTY terminals, pause/resume, and giving an AI agent
  framework (Vercel AI SDK, OpenAI Agents, Mastra, Anthropic, LangChain) sandbox
  tools via the ai() plugin. Use when adding a code sandbox to a project, running
  untrusted or model-generated code in isolation, or letting an LLM agent run
  commands/files/code safely.
metadata:
  homepage: https://sbox-sdk.vercel.app
  repository: https://github.com/vivek-k3/sbox-sdk
---

# sbox-sdk

`sbox-sdk` is one TypeScript API over many sandbox providers. You pick a provider
by importing its adapter; the rest of your code stays identical when you swap
providers. The core is fetch-only and runs on Node 20+, Bun, Deno, and edge/Workers.

## When to use this

- Adding an ephemeral code **sandbox** to run untrusted or model-generated code.
- Giving an AI agent tools to run commands, read/write files, or execute code.
- Supporting (or switching between) multiple sandbox providers behind one API.

## Setup

1. Install the SDK and the optional **peer dependency** for the adapter you want.
   E2B is the reference adapter (richest features):

   ```bash
   npm install sbox-sdk @e2b/code-interpreter
   ```

   Other adapters and their peers: Daytona → `@daytona/sdk`, Vercel →
   `@vercel/sandbox`, Modal → `modal`, Superserve → `@superserve/sdk`, Fly Sprites →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Maritime → `maritime-sdk`, Upstash Box → `@upstash/box`, Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, boxd → `@boxd-sh/sdk` (Node gRPC; public previews; memory snapshots), Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Archil → `disk` (Node >=22.19), Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Luxor → `@luxorai/sandbox` (Node 22+), Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Buddy → `@buddy-works/sandbox-sdk@0.3.0`, Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Baseten → `@basetenlabs/sandbox@0.5.0` (Node 22+), Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Microsandbox → `microsandbox` (Node 22+, matching native runtime), Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Boat → `@boatdev/sdk`, Blaxel →
   `@fly/sprites`, Freestyle → `freestyle`, Together → `together-sandbox`, Upstash Box → `@upstash/box`, Instabox → `@insforge/instabox-sdk` 0.11.x, Blaxel →
   `@blaxel/core`, Beam → `@beamcloud/beam-js`, Railway → `railway`. **No peer
   needed:** `sbox-sdk/docker` (local Docker/OrbStack/Podman), `sbox-sdk/tensorlake`
   (REST; `tensorlake` only for template builds), `sbox-sdk/fly`, and the
   **in-memory** provider (`sbox-sdk/memory`), which is the zero-config default
   for tests. Deprecated: `cloudflare`, `codesandbox` (use `together`), `runloop`.

   Boat uses `import { boat } from "sbox-sdk/boat"` with `BOAT_API_KEY`.
   It defaults to `noEnv: true`, has disk-only saved snapshots and private
   previews with `_token` query auth. Region selection, PTY, metrics, volumes
   and Dockerfile builds are unsupported. TTL is elapsed time, not idle time.
   Snapshot-template builds and fresh-disk forks use saved-snapshot resources;
   delete saved snapshots explicitly when finished.

2. Create a client and a sandbox. Each adapter is a subpath import:

   ```ts
   import { createSandboxClient } from "sbox-sdk";
   import { e2b } from "sbox-sdk/e2b";

   const client = createSandboxClient({
     provider: e2b({ apiKey: process.env.E2B_API_KEY! }),
   });

   const sandbox = await client.create({
     template: "node",
     lifecycle: { maxAgeMs: 60_000 },
   });
   ```

Baseten uses `import { baseten } from "sbox-sdk/baseten"` with
`{ apiKey: process.env.BASETEN_API_KEY!, teamId: process.env.BASETEN_TEAM_ID }`.
Its pinned experimental SDK requires Node 22+. It supports native streamed exec,
stdin, binary files, query-token previews, image builds, volumes and metrics.
It has automatic standby, but no explicit pause/resume, PTY, snapshots or
strict egress enforcement. Expiration only deletes. Private browser WebSocket
auth remains unverified; consult the Baseten adapter docs before relying on it.

## Core API

- **Commands** — `sandbox.commands.run(cmd, opts?)` returns an `ExecHandle` that is
  BOTH awaitable (buffered `{ stdout, stderr, exitCode }`) AND async-iterable
  (live output events). It **never throws on a non-zero exit** — the exit code is
  data; it only rejects on transport/provider failures (normalized to `SandboxError`).

  ```ts
  const res = await sandbox.commands.run("node -v");
  console.log(res.stdout, res.exitCode);
  ```

- **Files** — `sandbox.files.{read,write,list,mkdir,remove,rename,stat,exists,upload,download,watch}`.
  `read()` returns a `StoredFile` with `.text()`, `.bytes()`, `.stream()`.

  ```ts
  await sandbox.files.write("/app/index.js", "console.log('hi')");
  const file = await sandbox.files.read("/app/index.js");
  console.log(await file.text());
  ```

- **Capability-gated namespaces** are typed `undefined` when the provider can't do
  them — guard with `?.` or `sandbox.can(capability)`:
  - `sandbox.code?.runCode(code, { language })` — stateful interpreter (e.g. E2B).
  - `sandbox.ports?.expose(port)` — returns a public preview `{ url }`.
  - `sandbox.snapshots?.{create,restore,list,delete}`.
  - `sandbox.network?.setEgressPolicy(policy)`.

  - `sandbox.pty?.create({ cols, rows })`: interactive terminal (async-iterable bytes, `write`, `resize`).
  - `sandbox.ssh?.create()`, `client.templates?`, `client.volumes?`.

- **Templates**: `client.templates?.build({ source: { dockerfile, context } })`, or pass
  the spec inline as `create({ template: { source: {...} } })`. Builds run in the
  user's own account and are cached by content hash, so a second create doesn't rebuild.
  Check `client.capabilities.flags.templateSources`.

- **Previews**: `ports.expose(port, { visibility: "private" })` returns `{ url, wsUrl, auth }`.
  `browserUrl(preview, { protocol: "ws" })` (from `sbox-sdk`) gives a URL a browser
  WebSocket can open; it throws for header-only auth. Check `flags.previewBrowserAuth`.

- **Lifecycle** lives on the sandbox: `getInfo()` (live state), `setTimeout(ttlMs)`, `pause()`,
  `resume()`, `stop()`, `destroy()`, `fork()`, `metrics()`. Set `create({ lifecycle:
{ idleTimeoutMs, maxAgeMs, onIdle, autoResume } })`. Reconnect after a restart with
  `client.connect(id, { resume: true })`, or use `client.getOrCreate({ name })`.
  `client.verify()` checks credentials without creating anything.

- **Escape hatch** — `sandbox.raw()` is the native provider client, typed per adapter.

## Rules and gotchas

- **Never assume a capability exists.** `sandbox.code` / `ports` / `snapshots` /
  `network` / `pty` / `ssh` and `client.templates` / `volumes` are `undefined` on
  providers that don't support them. Use `?.` or
  `if (sandbox.can("codeInterpreter")) { ... }`.
- **`commands.run` does not throw on non-zero exit** — check `exitCode`. Wrap only
  for `SandboxError` (transport/quota/timeout), which carries a `retryable` flag.
- **Install the adapter's peer dep**, or the lazy import throws
  `ERR_MODULE_NOT_FOUND` naming the missing package.
- **Always bound a sandbox's life** with `lifecycle` (on `create`) or `setTimeout`, and
  call `destroy()` (or `stop`/`pause`) when done, so sandboxes don't leak.
- Provider-specific features outside the unified surface live behind `sandbox.raw()`.

## Giving an AI agent sandbox tools

Use the `ai()` plugin to expose the sandbox as tools shaped for your agent
framework. Install the framework's peer dependency (e.g. `ai` for the Vercel AI
SDK), then pass the matching framework adapter:

```ts
import { createSandboxClient } from "sbox-sdk";
import { e2b } from "sbox-sdk/e2b";
import { ai } from "sbox-sdk/ai";
import { aiSdk } from "sbox-sdk/ai-sdk"; // or mastra(), openaiAgents(), anthropic(), langchain()
import { generateText } from "ai";

const client = createSandboxClient({
  provider: e2b({ apiKey: process.env.E2B_API_KEY! }),
  plugins: [ai({ framework: aiSdk() })],
});

const sandbox = await client.create({ template: "node" });

// `sandbox.tools` is shaped for the framework and capability-gated to the provider.
await generateText({ model, prompt, tools: sandbox.tools });
```

- Framework adapters: `aiSdk()` (Vercel AI SDK), `mastra()`, `openaiAgents()`,
  `anthropic()` (Claude), `langchain()` — imported from `sbox-sdk/<framework>`.
- One AI framework per client; the client throws if you pass two.
- Gate dangerous tools with a policy: `ai({ framework, policy: { defaults: { destructive: "ask" }, onApprovalRequest } })`.
  Destructive operations (delete, destroy) ask for approval by default.

## Reference documentation

The docs are at <https://sbox-sdk.vercel.app> and are available as plain markdown for LLMs:

- **Index for LLMs:** <https://sbox-sdk.vercel.app/llms.txt>
- **Any page as markdown:** append the path to `/llms.mdx`, e.g.
  <https://sbox-sdk.vercel.app/llms.mdx/general/usage>
- Key pages: `/general/usage`, `/general/capabilities`, `/api/sandbox`,
  `/adapters/e2b`, `/ai/overview`.

When you need exact signatures or provider capability tables, fetch the relevant
`/llms.mdx/...` page rather than guessing.

### Maritime short-lived VMs

`maritime()` from `sbox-sdk/maritime` drives Maritime short-lived VMs (`MARITIME_API_KEY`,
optional `MARITIME_API_URL`). Idle timeout is whole minutes 1-60; `onIdle` is `"pause"` or `"destroy"`.
`maxAgeMs` is rejected. Provider `timeLimitMinutes` accepts 5-1440 minutes of running time,
restarting after resume. Exec is polled, so streaming is emulated;
stdin and PTY are unsupported. Python code contexts need `template: "code-interpreter"`.
Snapshots capture disk and memory. Region, volumes, secrets, GPUs, CIDR/deny egress rules
and credential injection are rejected.

### Archil

Import `archil` from `sbox-sdk/archil`. Auth resolves `ARCHIL_API_KEY` and `ARCHIL_REGION`. Persistent Firecracker VMs support pause/resume, fork, PTY, native binary files and disk volumes. Private previews use `X-Archil-Token` headers and cannot authenticate browser WebSockets directly. OCI image preparation is emulated: cache-key/name lookup lasts for the provider instance, while image IDs remain usable across instances. No standalone snapshots or programmatic SSH credentials. Destroy children before their parent. Custom egress requires a paid Archil plan; verify only lists one disk and never creates resources.

## Luxor Agent Cloud

Import `luxor` from `sbox-sdk/luxor`. Install `@luxorai/sandbox` 1.7.x and use Node 22+.
The SDK reads `LUXOR_API_KEY` or `LUXOR_AUTH_TOKEN`, with legacy `TENKI_*` fallbacks.
Use `client.verify()` for a non-creating identity check. Previews are public only;
`dial()` and SSH raw transports do not supply unified browser auth or SSH credentials.
Templates accept Luxor registry images or snapshots, not arbitrary OCI images or Dockerfiles.
Egress allowlists apply at creation; mutable egress policy and automatic header injection are unsupported. Luxor requires guest `secrets://` placeholders, so its credential rules do not map to unified `network.inject`.
The default fixed lifetime is 30 minutes and commands do not extend it. `maxAgeMs` and
`setTimeout()` accept up to 24 hours. Idle timeouts and auto-resume are unsupported.
Pause and snapshots preserve memory and disk; snapshots restore into new sessions.
Fork is limited to 1..10 children and cannot be used with attached volumes.

## Buddy Sandboxes

Import `buddy` from `sbox-sdk/buddy`. Install the exact optional peer
`@buddy-works/sandbox-sdk@0.3.0`; it needs Node ^20.19.0 or >=22.12.0.
Set BUDDY_TOKEN, BUDDY_WORKSPACE and BUDDY_PROJECT, optionally BUDDY_REGION
(US, EU, AS) or BUDDY_API_URL. Enable the API in workspace settings and grant
SANDBOX_READ / SANDBOX_WRITE / SANDBOX_MANAGE as needed. `verify()` only lists.

Use ubuntu:22.04 / ubuntu:24.04 as template strings, `fromSnapshot` for existing
snapshot IDs, or snapshot-only `client.templates.build()` results. Builds use a
temporary VM and cost money. No Dockerfile or image builds. The fixed local disk
persists across `stop()` / `resume()`; RAM does not. Map lifecycle.idleTimeoutMs
to idle stop only. Hard maxAgeMs, setTimeout, pause and disabling traffic wake-up
are unsupported. Never substitute stop for destroy when cleaning up.

Tracked commands use Node framing to split Buddy's merged logs into stdout and
stderr, with real exit codes, cwd/env, timeouts and finite ExecOptions.stdin.
Interactive stdin, PTY, programmatic SSH credentials, volumes, egress control,
metrics, GPUs, file watching and named vault references are unsupported.
Private previews need explicit stable `previewAuth: { username, password }` and
return Basic Authorization headers; they cannot authenticate browser WebSockets.

### Microsandbox

- Import `microsandbox` or `microsandboxCloud` from `sbox-sdk/microsandbox`.
  The cloud factory also has a `sbox-sdk/microsandbox-cloud` discovery alias.
- Both factories capture their destination without changing `process.env`.
  Cloud options are `apiKey`, `apiUrl`, or an explicit stored `profile`.
- `template` is an OCI image, default `alpine:3.22`. No Dockerfile/Sandboxfile
  build API maps to `templates.build()`.
- Local supports retained jobs, PTY, pause, disk/full snapshots, fork, metrics,
  named volumes and public loopback HTTP previews. Cloud has no retained jobs,
  pause, fork, metrics or mapped Services; its disk snapshots require `stop()`.
- Network allow/deny rules and whole-second lifecycle limits are creation-only.
  Inline env secret values are supported; vault refs, egress SecretRef and
  header injection are rejected. Placeholder substitution is not header insertion.
- SDK 0.8.3's full npm package omits platform binary dependencies. Follow the
  adapter install guide for a matching binary or lean provider registration.
  Offline fake conformance works on Node 20.10; real SDK tests require Node 22.

### Instabox

Use `instabox` from `sbox-sdk/instabox` with `INSTABOX_API_KEY` and optional `INSTABOX_API_URL`.
Install `@insforge/instabox-sdk@~0.11.0`. Foreground exec streams stdout/stderr separately and
accepts fixed stdin; background output is merged and stdin is shell-piped. Lifetime timeouts
are retired: use idle pause, never `ttlMs` or `lifecycle.maxAgeMs`. Snapshots and emulated
forks copy disks only. Private previews use `_token` query auth, including browser WebSockets.
No PTY, SDK template build, region/egress controls or volume mounts. CLI image imports can
produce private snapshots for `fromSnapshot`. SSH returns a key, certificate and known-hosts
entry that must be saved as documented. Set `vault:false` when account Vault delivery is unwanted.
