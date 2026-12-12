# sbox-sdk

**One TypeScript API for every sandbox provider.** Swap providers in one line;
route and fail over between them.

- **Portable.** Every provider in the [table below](#providers) behind one
  `Sandbox` / `SandboxClient` interface. Every adapter passes a shared
  conformance suite. No lock-in.
- **Reliable.** [`router()`](#routing-and-sandbox-cloud) picks a provider by
  capability, cost or your own strategy. It fails over only when a retry is
  safe: the error proves no sandbox was created, or you passed an
  idempotency key.
- **Agent-ready.** Typed [tool sets](#ai-agent-tools) for the Vercel AI SDK,
  Mastra, OpenAI Agents, Anthropic and LangChain, with an approval policy. An
  MCP server for Claude Code, Cursor and Codex is coming.
- **Production.** [sbox Cloud](https://www.sbox-sdk.dev/cloud) gives your code
  one key. Provider keys are encrypted server-side, routing and failover run on
  the server, and usage and spend controls work per workspace, project, key and
  end-customer. Invite-only for now:
  [request access](https://platform.sbox-sdk.dev/sign-in).

Bring your own provider keys; each provider bills you directly.

> Status: **alpha** (`0.x`). Adapters for every provider in the
> [table below](#providers), plus a built-in in-memory provider. Every adapter
> passes the shared conformance suite offline against a fake of its real SDK.
> `docker` and `agentos` also pass it live; the cloud adapters need live
> verification with real accounts (see `pnpm test:live`).

📚 **Docs:** [www.sbox-sdk.dev](https://www.sbox-sdk.dev)

## Install

```bash
npm install sbox-sdk
# then install the provider SDK you use (an optional peer dependency):
npm install @e2b/code-interpreter
```

> **`npm install` fails with `ERESOLVE` on sbox-sdk 0.1.0–0.2.5.** Those
> versions declare optional peers that npm can't reconcile
> (`@openai/agents >=0.12` vs. `@cloudflare/sandbox@0.12`'s own
> `@openai/agents ^0.3.3`). Upgrade to 0.2.6 or later with `npm install sbox-sdk@latest`, or
> stay on the old version with `npm install sbox-sdk@0.2.5 --legacy-peer-deps`.
> pnpm and yarn are not affected. If you use the Cloudflare adapter, install
> `@cloudflare/sandbox@0.12` (1.x is not supported yet); a bare
> `npm install @cloudflare/sandbox` next to sbox-sdk picks 0.12 for you.

## Quickstart

```ts
import { createSandboxClient } from "sbox-sdk";
import { e2b } from "sbox-sdk/e2b";

const client = createSandboxClient({
  provider: e2b({ apiKey: process.env.E2B_API_KEY! }),
});
const sandbox = await client.create({
  template: "base",
  lifecycle: { idleTimeoutMs: 10 * 60_000, onIdle: "pause" },
});

// exec: await for a buffered result (never throws on non-zero exit):
const res = await sandbox.commands.run("echo hi", { cwd: "/tmp" });
console.log(res.exitCode, res.stdout);

// ...or for-await the SAME handle to stream live:
for await (const ev of sandbox.commands.run(["python", "train.py"])) {
  if (ev.type === "stdout") process.stdout.write(ev.data);
}

// filesystem (web-standard bodies in, StoredFile out):
await sandbox.files.write("/tmp/data.json", JSON.stringify({ ok: true }));
const text = await (await sandbox.files.read("/tmp/data.json")).text();

await sandbox.destroy();
await client.dispose();
```

Zero config? `createSandboxClient()` defaults to a built-in in-memory provider,
which is useful for tests and local dev:

```ts
const sb = await createSandboxClient().create();
await sb.commands.run("echo works offline");
```

## Build a template from a Dockerfile

Templates build **in your own provider account** and are cached by content hash,
so the second `create()` boots instantly instead of rebuilding:

```ts
const sandbox = await client.create({
  template: { source: { dockerfile, context: "./desktop" } },
  resources: { vcpus: 2, memoryMB: 4096, shmMB: 1024 },
  onTemplateEvent: (e) => console.log(e),
});
```

## Previews a browser can open

```ts
import { browserUrl } from "sbox-sdk";

const vnc = await sandbox.ports!.expose(6080, { visibility: "private" });
const ws = browserUrl(vnc, { protocol: "ws", path: "/websockify" });
```

`browserUrl` bakes in query-token or signed-URL auth, and throws when a provider
only supports header auth. Check `client.capabilities.flags.previewBrowserAuth`.

## Swap providers, keep your code

```ts
import { daytona } from "sbox-sdk/daytona";
const client = createSandboxClient({
  provider: daytona({ apiKey: process.env.DAYTONA_API_KEY! }),
});
// every sandbox.commands / sandbox.files call site above is unchanged
```

Each provider declares a static **capability table**. Sub-APIs a provider can't
do (`code`, `ports`, `snapshots`, `network`, `pty`, `ssh`, `templates`, `volumes`)
are typed `undefined` (a compile error to call), and unsupported features throw
`NotSupportedError` before any network call.

## Providers

| Provider           | Import                        | Peer SDK                                  | Templates                    | Browser-safe private previews |
| ------------------ | ----------------------------- | ----------------------------------------- | ---------------------------- | ----------------------------- |
| Docker (local)     | `sbox-sdk/docker`             | _none (Engine API)_                       | ✅                           | n/a (localhost)               |
| Rivet agentOS      | `sbox-sdk/agentos`            | `@rivet-dev/agentos-core` (Node 22+)      | ❌                           | n/a (no ports)                |
| E2B                | `sbox-sdk/e2b`                | `@e2b/code-interpreter`                   | ✅                           | ❌ (header token)             |
| Daytona            | `sbox-sdk/daytona`            | `@daytona/sdk`                            | ✅                           | ✅                            |
| Vercel             | `sbox-sdk/vercel`             | `@vercel/sandbox`                         | ❌                           | ❌ (public only)              |
| Modal              | `sbox-sdk/modal`              | `modal`                                   | ✅                           | ✅                            |
| Tensorlake         | `sbox-sdk/tensorlake`         | _none_ (`tensorlake` for builds)          | ✅                           | ❌ (header token)             |
| Superserve         | `sbox-sdk/superserve`         | `@superserve/sdk`                         | ✅                           | ✅                            |
| Fly Sprites        | `sbox-sdk/sprites`            | `@fly/sprites`                            | ❌                           | ❌                            |
| Freestyle          | `sbox-sdk/freestyle`          | `freestyle`                               | ✅                           | ❌                            |
| Together           | `sbox-sdk/together`           | `together-sandbox`                        | ✅                           | n/a                           |
| Boat               | `sbox-sdk/boat`               | `@boatdev/sdk`                            | ✅ (snapshot-only, emulated) | ✅ (query token)              |
| Upstash Box        | `sbox-sdk/upstash-box`        | `@upstash/box`                            | ❌                           | ❌ (header token)             |
| Styne              | `sbox-sdk/styne`              | _none (REST)_                             | ✅ (image)                   | ❌ (header token)             |
| Agent37            | `sbox-sdk/agent37`            | _none (REST)_                             | ✅                           | ✅ (signed URL)               |
| Instabox           | `sbox-sdk/instabox`           | `@insforge/instabox-sdk`                  | ❌                           | ✅ (query token)              |
| Microsandbox       | `sbox-sdk/microsandbox`       | `microsandbox` (Node 22+, native runtime) | ❌                           | n/a (localhost)               |
| Microsandbox Cloud | `sbox-sdk/microsandbox-cloud` | `microsandbox` (Node 22+)                 | ❌                           | ❌ (Services not mapped)      |
| Baseten            | `sbox-sdk/baseten`            | `@basetenlabs/sandbox@0.5.0`              | ✅                           | ⚠️ query; WS unverified       |
| Buddy Sandboxes    | `sbox-sdk/buddy`              | `@buddy-works/sandbox-sdk@0.3.0`          | ❌                           | ❌ (Basic header)             |
| Luxor              | `sbox-sdk/luxor`              | `@luxorai/sandbox` (Node 22+)             | ✅ (Luxor image/snapshot)    | ❌ (public only)              |
| Archil             | `sbox-sdk/archil`             | `disk` >=1.15.1                           | OCI image                    | ❌ (header token)             |
| boxd               | `sbox-sdk/boxd`               | `@boxd-sh/sdk`                            | ❌                           | public only                   |
| Maritime           | `sbox-sdk/maritime`           | `maritime-sdk`                            | ✅                           | ✅ (query token)              |
| Blaxel             | `sbox-sdk/blaxel`             | `@blaxel/core`                            | ✅                           | ✅                            |
| Beam               | `sbox-sdk/beam`               | `@beamcloud/beam-js`                      | ✅                           | n/a                           |
| Railway            | `sbox-sdk/railway`            | `railway`                                 | ❌                           | n/a                           |
| Northflank         | `sbox-sdk/northflank`         | `@northflank/js-client`                   | ✅ (image)                   | ❌                            |
| Fly Machines       | `sbox-sdk/fly`                | _none (REST)_                             | ❌                           | n/a                           |
| AWS Lambda         | `sbox-sdk/aws-lambda`         | `@aws-sdk/client-lambda-microvms`         | ✅                           | ❌                            |
| Morph ⚠️           | `sbox-sdk/morph`              | `morphcloud`                              | ✅                           | ❌                            |
| Cloudflare ⛔      | `sbox-sdk/cloudflare`         | `@cloudflare/sandbox` ~0.12               | ❌                           | n/a                           |
| CodeSandbox ⛔     | `sbox-sdk/codesandbox`        | `@codesandbox/sdk`                        | ❌                           | ❌                            |
| Runloop ⛔         | `sbox-sdk/runloop`            | `@runloop/api-client`                     | ❌                           | n/a                           |

⚠️ maintenance-only (unmaintained upstream TS SDK) · ⛔ deprecated: still shipped, but they log a deprecation warning and will be removed in a future release.
Full capability matrix: [www.sbox-sdk.dev/general/capabilities](https://www.sbox-sdk.dev/general/capabilities).

## AI agent tools

Turn any sandbox into a framework-shaped tool set with a risk/approval policy:

```ts
import { ai } from "sbox-sdk/ai";
import { aiSdk } from "sbox-sdk/ai-sdk";

const client = createSandboxClient({
  provider: e2b(),
  plugins: [
    ai({ framework: aiSdk(), policy: { defaults: { destructive: "ask" } } }),
  ],
});
const sandbox = await client.create();
// sandbox.tools is typed for the Vercel AI SDK, capability-gated + policy-aware
```

Adapters ship for the Vercel AI SDK, Mastra, OpenAI Agents, Anthropic, and
LangChain. See the [AI docs](https://www.sbox-sdk.dev/ai/overview).

Microsandbox is beta. `microsandbox()` selects local microVMs and
`microsandboxCloud()` selects a retained cloud context. Both factories are also
exported from `sbox-sdk/microsandbox`. Install a matching native binding as
explained in the [adapter guide](https://www.sbox-sdk.dev/adapters/microsandbox).
Image references go directly in `template`; Sandboxfiles are not Dockerfiles and
`templates.build()` is unsupported. Local previews are public loopback HTTP.
Cloud Services are not mapped because SDK 0.8.3 cannot bind them to a context.
Network policies and whole-second idle/max-age limits apply at creation; live
policy/timeout changes and secrets-vault lookups are unsupported.

## Routing and Sandbox Cloud

- **`router()`** (`sbox-sdk/router`) is itself a provider: it picks among several
  candidate providers on `create()` by capability, cost or your own strategy. See
  the [source and options](https://github.com/Vivek-k3/sbox-sdk/blob/main/packages/sbox-sdk/src/router/index.ts).
- **`cloud()`** (`sbox-sdk/cloud`) is a client for an sbox gateway: one API key,
  provider keys and routing held server-side. The hosted gateway is not generally
  available yet; see [www.sbox-sdk.dev/cloud](https://www.sbox-sdk.dev/cloud).

## Examples

Runnable examples under [`examples/`](./examples). Each runs offline with no
keys, has a vitest suite that runs it in CI, and switches to a real provider
with one environment variable.

| Example                                     | What it shows                                                                                    | Real provider                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| [`app-builder`](./examples/app-builder)     | An agent writes a web app, starts it, and exposes a port for a preview URL, behind an approval   | `SBOX_PROVIDER=e2b` or `daytona`                |
| [`coding-agent`](./examples/coding-agent)   | A Vercel AI SDK agent that writes and runs code in a sandbox, with an approval policy            | `OPENAI_API_KEY=...` or `ANTHROPIC_API_KEY=...` |
| [`data-analyst`](./examples/data-analyst)   | An agent uploads a CSV, runs a script in the sandbox, and reads the summary file back            | `SBOX_PROVIDER=e2b`                             |
| [`failover`](./examples/failover)           | `router()` with `failover: "safe"`: route events, `idempotencyKey`, what "safe" refuses to retry | `PRIMARY=e2b BACKUP=daytona`                    |
| [`provider-swap`](./examples/provider-swap) | One script on memory and Docker, with an identical result table                                  | `SBOX_PROVIDER=e2b`                             |

```bash
pnpm install && pnpm --filter sbox-sdk build
cd examples/failover && pnpm start
```

## Telemetry

The SDK sends **anonymous usage events to PostHog by default**: SDK version,
runtime and platform, provider, operation type, success/failure, duration, exit
code, and the shape of a create request (size, vCPUs, memory, disk, region,
timeouts, and flags for GPU, env, secrets, volumes and network policy). It never
sends API keys, command strings, file paths or contents, env or secret names or
values, stdout/stderr, or sandbox, template or snapshot ids. Because events are a
server-side request, PostHog can see the sender's IP address; the SDK disables
GeoIP enrichment on every event. The first send in a process prints a one-line
notice to stderr.

Opt out with any of:

```ts
createSandboxClient({ telemetry: false });
```

```bash
DO_NOT_TRACK=1
SBOX_TELEMETRY=0              # also: SBOX_TELEMETRY_DISABLED=1, SBOX_DISABLE_TELEMETRY=1
SBOX_TELEMETRY_QUIET=1        # keep telemetry on, hide the first-send notice (the notice is also skipped when `CI` is set, unless it is `false`/`0`/`no`/`off`)
```

Full details: [www.sbox-sdk.dev/general/telemetry](https://www.sbox-sdk.dev/general/telemetry).

## CLI

The package ships a `sbox` bin. Credentials come from the environment
(`E2B_API_KEY`, `DAYTONA_API_KEY`, …); `caps` and `doctor` run fully offline:

```bash
npx sbox caps daytona                        # print a provider's capability matrix
npx sbox doctor e2b                          # check node + the provider SDK
npx sbox verify e2b                          # check credentials without creating anything
npx sbox exec microsandbox -- uname -a       # local libkrun microVM; native runtime required
npx sbox exec docker -- uname -a             # run one command in a fresh sandbox
npx sbox list e2b                            # list live sandboxes
npx sbox templates build daytona ./desktop   # build ./desktop/Dockerfile as a template
```

## Monorepo layout

This is a pnpm + Turborepo monorepo (Node >= 20):

- `packages/sbox-sdk`: the SDK itself (core router, adapters, agent-tools, AI layer, CLI).
- `packages/config`: shared `tsconfig.base.json`.
- `examples/*`: runnable examples, each its own workspace package.
- `apps/web`: the docs + marketing site ([www.sbox-sdk.dev](https://www.sbox-sdk.dev)).

## Development

```bash
pnpm install
pnpm build        # turbo build
pnpm test         # turbo test (SDK unit + offline conformance, no network)
pnpm types        # typecheck incl. test files (tsgo)
pnpm check        # lint + format (ultracite = oxlint + oxfmt)
pnpm fix          # auto-fix lint + format

# live conformance against real providers (only those with credentials set):
pnpm --filter sbox-sdk test:live
SBOX_LIVE=docker pnpm --filter sbox-sdk test:live

# after changing a capability table, regenerate the docs-site matrix:
pnpm --filter sbox-sdk build && pnpm --filter sbox-sdk gen:capabilities
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, tests and how to add an adapter.

Releases are automated: a merge to `main` that changes the package or its build
config publishes the next patch of `sbox-sdk` to npm (docs-only changes don't).
Put `#minor` or `#major` in the commit message that lands on `main` to bump
those instead.

## License

[MIT](./LICENSE) © Vivek Kornepalli
