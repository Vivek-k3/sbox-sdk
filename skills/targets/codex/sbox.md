<!-- sbox:start -->
## sbox-sdk

Run shell commands, files, dev servers and previews in an isolated sandbox with sbox-sdk, one TypeScript API over E2B, Daytona, Vercel, Modal, Docker and other providers. Use when code, including model-generated code, must run somewhere other than the host, when adding a sandbox provider, or when an AI agent needs sandbox tools with an approval policy.

`sbox-sdk` is one TypeScript API over many sandbox providers. Importing a different adapter is the only change needed to swap providers. Node 20 or newer.

Read the Providers reference at the end of this file before choosing a provider and the Agent tools reference at the end of this file before wiring tools into an agent.

### Install

```bash
npm install sbox-sdk
npm install @e2b/code-interpreter   # the peer package for your provider
```

Each adapter needs its own peer package, listed in the Providers reference at the end of this file. `docker`, `fly`, `styne` and `agent37` need none, and `memory` runs in process.

If an import fails with a missing package, install the peer. `npx sbox-sdk doctor <provider>` checks Node and the peer package.

### Pick a provider

1. Use the provider the project already has credentials for. If none, ask the user. Do not ask them to paste a key into the chat: tell them which env var to set.
2. Read credentials from the environment. Never hardcode, log or echo a key.
3. With no credentials, use `memory()` from `sbox-sdk/memory` for tests (it is also the default when `createSandboxClient()` gets no provider), or `docker()` from `sbox-sdk/docker` for local runs.
4. Check before building: `npx sbox-sdk verify <provider>` tests credentials without creating a sandbox, and `npx sbox-sdk caps <provider>` prints what the provider supports.

Common providers (full list in the Providers reference at the end of this file):

| Provider | Import | Peer package | Env |
| --- | --- | --- | --- |
| E2B | `import { e2b } from "sbox-sdk/e2b"` | `@e2b/code-interpreter` | `E2B_API_KEY` |
| Daytona | `import { daytona } from "sbox-sdk/daytona"` | `@daytona/sdk` | `DAYTONA_API_KEY` |
| Vercel | `import { vercel } from "sbox-sdk/vercel"` | `@vercel/sandbox` | `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` or `VERCEL_OIDC_TOKEN` |
| Modal | `import { modal } from "sbox-sdk/modal"` | `modal` | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` |
| Docker | `import { docker } from "sbox-sdk/docker"` | none | none (local Docker) |

### Create, run, destroy

```ts
import { createSandboxClient } from "sbox-sdk";
import { e2b } from "sbox-sdk/e2b";

const client = createSandboxClient({
  provider: e2b({ apiKey: process.env.E2B_API_KEY }),
});

const sandbox = await client.create({
  lifecycle: { maxAgeMs: 10 * 60_000 },
});
try {
  const res = await sandbox.commands.run("node --version");
  console.log(res.exitCode, res.stdout);
} finally {
  await sandbox.destroy();
  await client.dispose();
}
```

Always destroy. Put `destroy()` in `finally` so it runs when a command or an assertion throws. `lifecycle.maxAgeMs` is a backstop for a crashed process, not a replacement for `destroy()`. `stop()` and `pause()` keep the sandbox around, and only `destroy()` removes it. To find strays, run `npx sbox-sdk list <provider>` or iterate `client.list()`.

Use `lifecycle`, not the deprecated `ttlMs` and `onIdle` fields. Some providers ignore a lifecycle field they cannot honor. Set `strictSpec: true` on `createSandboxClient` to get a `NotSupported` error instead of a silent ignore.

### Commands

`commands.run` returns a handle you can `await` for the buffered result or iterate for live output. It does not throw on a non-zero exit. Read `exitCode`.

```ts fragment
const res = await sandbox.commands.run("npm test", {
  cwd: "/app",
  env: { CI: "1" },
  timeoutMs: 120_000,
});
if (res.exitCode !== 0) {
  console.error(res.stderr);
}

for await (const event of sandbox.commands.run("npm install")) {
  if (event.type === "stdout") {
    process.stdout.write(event.data);
  }
}
```

A rejected `commands.run` means a transport or provider failure, not a failing command. For a long-running process such as a dev server, use `commands.spawn`, which returns once the process has started.

### Files

Create parent directories before writing. Paths are inside the sandbox.

```ts fragment
await sandbox.files.mkdir("/app", { recursive: true });
await sandbox.files.write("/app/index.js", "console.log('hi')");

const file = await sandbox.files.read("/app/index.js");
console.log(await file.text());

for (const entry of await sandbox.files.list("/app")) {
  console.log(entry.type, entry.path);
}
console.log(await sandbox.files.exists("/app/missing.txt"));
```

`files.write` takes a string, bytes or a stream. `read` returns an object with `text()`, `bytes()` and `stream()`.

### Ports and previews

`sandbox.ports` is `undefined` on providers without port exposure, so use `?.`. Start the server first, wait until it answers, then expose the port.

```ts fragment
await sandbox.commands.spawn("python3 -m http.server 8000", { cwd: "/app" });

for (let i = 0; i < 30; i++) {
  const probe = await sandbox.commands.run("curl -fsS http://localhost:8000/");
  if (probe.exitCode === 0) {
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

const preview = await sandbox.ports?.expose(8000);
console.log(preview?.url);
```

Previews are public by default on most providers. For a private preview, pass `{ visibility: "private" }` and read `preview.auth`. To open a private preview in a browser, use `browserUrl`, which throws `NotSupportedError` when the provider only supports header auth.

```ts fragment
import { browserUrl } from "sbox-sdk";

const preview = await sandbox.ports?.expose(3000, { visibility: "private" });
if (preview) {
  console.log(preview.auth?.type, browserUrl(preview));
}
```

### Capabilities

Optional features are `undefined` when a provider lacks them: `sandbox.ports`, `code`, `snapshots`, `network`, `pty`, `ssh`, and `client.templates`, `client.volumes`. Guard with `?.` or an `if`, and never assume a capability exists. `sandbox.can("snapshot")` answers the same question at runtime for a provider chosen by config.

```ts fragment
if (sandbox.snapshots) {
  const snap = await sandbox.snapshots.create({ name: "after-install" });
  console.log(snap.id);
} else {
  console.log("snapshots are not supported on", sandbox.provider);
}
```

To restrict network access for untrusted code, set `network` at create time. It needs the `egressControl` capability.

```ts fragment
const locked = await client.create({
  network: { mode: "allow-list", domains: ["registry.npmjs.org"] },
});
await locked.destroy();
```

### Several providers: router, failover, idempotencyKey

`router()` is itself a provider. It picks among candidates when `create()` runs and fails over to the next one when a create fails.

```ts
import { createSandboxClient } from "sbox-sdk";
import { daytona } from "sbox-sdk/daytona";
import { e2b } from "sbox-sdk/e2b";
import { router } from "sbox-sdk/router";

const jobId = "job-42";

const client = createSandboxClient({
  provider: router({
    candidates: [
      e2b({ apiKey: process.env.E2B_API_KEY }),
      daytona({ apiKey: process.env.DAYTONA_API_KEY }),
    ],
    requires: ["snapshot"],
    strategy: "priority",
    failover: "safe",
    onRoute: (event) => console.error(event.type),
  }),
});

const sandbox = await client.create({ idempotencyKey: jobId });
console.log(sandbox.id);
await sandbox.destroy();
```

Failover rules:

- Routing happens only at create time. A sandbox stays on the provider it was created on, and its id is prefixed with the route name, such as `e2b:abc123`.
- `failover: "safe"` (the default) moves to the next candidate only when the error proves no sandbox was created (`Unauthorized`, `QuotaExceeded`, `NotSupported`, `Validation`, `ProviderNotFound`), or when you passed `idempotencyKey`. `"always"` fails over on any error and can orphan a sandbox after an ambiguous timeout. `"never"` fails on the first error.
- Always pass `idempotencyKey` to `create` when using a router or the client `fallback` option. Without a key, a timeout or generic provider error does not fail over, because the first attempt may have created a sandbox.
- Use one stable key per sandbox you want, such as a job id. Reuse the same key when retrying the same job. Do not reuse a key for a different sandbox.
- `requires` drops candidates that lack a capability. The router only promises what every remaining candidate can do. Templates and volumes are not routed.
- If every candidate fails, `create` throws `AllProvidersFailedError` with an `attempts` array of `{ provider, error }`. If only one candidate was tried, you get that candidate's own error.
- The client already retries retryable create errors twice with the same key, so a retry does not start a second sandbox. Tune it with `retry`.

### Agent tools and approval

`ai()` adds framework-shaped tools to `sandbox.tools`, limited to what the provider supports. Install `zod` and the framework package, then pick the adapter from the Agent tools reference at the end of this file.

```ts
import { generateText, stepCountIs } from "ai";
import { createSandboxClient } from "sbox-sdk";
import { ai } from "sbox-sdk/ai";
import { aiSdk } from "sbox-sdk/ai-sdk";
import { e2b } from "sbox-sdk/e2b";

declare function askUser(question: string): Promise<boolean>;

const client = createSandboxClient({
  provider: e2b({ apiKey: process.env.E2B_API_KEY }),
  plugins: [
    ai({
      framework: aiSdk(),
      policy: {
        defaults: { destructive: "ask" },
        forbid: ["sbox_set_egress"],
        onApprovalRequest: async (request) =>
          askUser(`${request.title}: ${JSON.stringify(request.input)}`),
      },
    }),
  ],
});

const sandbox = await client.create({ lifecycle: { maxAgeMs: 600_000 } });
try {
  const result = await generateText({
    model: "anthropic/claude-sonnet-5-5",
    prompt: "Write a script that prints the first 10 primes, then run it.",
    tools: sandbox.tools,
    stopWhen: stepCountIs(10),
  });
  console.log(result.text);
} finally {
  await sandbox.destroy();
  await client.dispose();
}
```

- Each tool call is decided as `allow`, `ask` or `deny`. Defaults: `safe` and `mutating` calls are allowed, `destructive` calls (removing files, stopping or destroying the sandbox) ask.
- `ask` calls `onApprovalRequest`. If you do not provide one, `ask` proceeds without a human, except on OpenAI Agents, which pauses the run. For unattended agents, set `defaults: { destructive: "deny" }` or list tools in `forbid`.
- The agent's tools do not replace your own `destroy()`. Destroy the sandbox when the task ends.

### Errors

Every failure is a `SandboxError` with a `code`, a `retryable` flag, and the `provider`. A non-zero command exit is not an error.

```ts fragment
import { SandboxError } from "sbox-sdk";

try {
  await client.create({ lifecycle: { maxAgeMs: 600_000 } });
} catch (err) {
  if (!(err instanceof SandboxError)) {
    throw err;
  }
  if (err.code === "QuotaExceeded" && err.reason === "budget") {
    console.error("Spend cap reached. Do not retry.");
  } else if (err.code === "QuotaExceeded") {
    console.error("Limit reached, retry after", err.retryAfterMs);
  } else if (err.code === "NotSupported") {
    console.error("This provider cannot do that:", err.message);
  } else if (err.code === "Validation") {
    console.error("Fix the options:", err.message);
  }
}
```

| Code | Meaning | What to do |
| --- | --- | --- |
| `QuotaExceeded` | Provider limit, rate limit or billing limit. Retryable, except a spend cap (`reason: "budget"`, see `isBudgetError`). | Do not loop. The client has already retried twice. Wait `retryAfterMs` if set, destroy leftover sandboxes found with `client.list()`, or fail over to another provider. For a budget error, stop and tell the user to raise the cap. |
| `NotSupported` | The provider lacks a capability. Thrown before any network call. | Do not retry. Check `sandbox.can(...)` or `npx sbox-sdk caps <provider>`. Use another provider, or another route such as `commands.run` instead of `code.runCode`. |
| `Validation` | Bad options, such as a negative lifetime or a volume on a provider without volumes. | Fix the input. Retrying the same call fails the same way. |
| `Unauthorized` | Missing, wrong or expired credentials. | Check the env var in the Providers reference at the end of this file, run `npx sbox-sdk verify <provider>`, and ask the user to fix the key. |
| `Timeout` | An operation exceeded `timeoutMs` or the sandbox lifetime. | Raise `timeoutMs`, or split the work. |
| `NotFound` | The sandbox, file or process does not exist, often because its lifetime ended. | Create a new sandbox. |
| `Conflict` | State or idempotency conflict, such as a duplicate create. | Check whether the sandbox already exists before creating another. |
| `AllProvidersFailed` | Every candidate failed. | Read `err.attempts` to see why each one failed. |

### More

- Docs for LLMs: https://www.sbox-sdk.dev/llms.txt. Any docs page as markdown: `https://www.sbox-sdk.dev/llms.mdx/<path>`, for example `/general/usage`, `/general/capabilities`, `/adapters/e2b`.
- Anonymous usage telemetry is on by default. Turn it off with `createSandboxClient({ telemetry: false })` or `SBOX_TELEMETRY=0`.
- Provider-specific features outside the shared API are behind `sandbox.raw()`.

### Reference: Agent tools

`ai()` from `sbox-sdk/ai` grafts framework-shaped tools onto `sandbox.tools`. The tools are limited to what the provider supports. Install `zod` and the framework's own package.

| Framework | Import | Peer package |
| --- | --- | --- |
| Vercel AI SDK | `import { aiSdk } from "sbox-sdk/ai-sdk"` | `ai` |
| Mastra | `import { mastra } from "sbox-sdk/mastra"` | `@mastra/core` |
| OpenAI Agents | `import { openaiAgents } from "sbox-sdk/openai"` | `@openai/agents` |
| Anthropic (Claude) | `import { anthropic } from "sbox-sdk/anthropic"` | `@anthropic-ai/sdk` |
| LangChain | `import { langchain } from "sbox-sdk/langchain"` | `@langchain/core` |

Use one framework per client.

#### Tools

| Tool | What it does | Default decision |
| --- | --- | --- |
| `sbox_exec` | Run a shell command | allow |
| `sbox_run_code` | Run code in an interpreter | allow |
| `sbox_fs_read` | Read a file | allow |
| `sbox_fs_write` | Write a file | allow |
| `sbox_fs_list` | List a directory | allow |
| `sbox_fs_remove` | Delete a file or directory | ask |
| `sbox_expose_port` | Expose a port as a preview URL | allow |
| `sbox_snapshot` | Create, list, restore or delete snapshots | allow, but restore and delete ask |
| `sbox_lifecycle` | Info, stop, pause, resume, destroy | allow, but stop and destroy ask |
| `sbox_set_egress` | Change the network policy | allow |

`sbox_run_code`, `sbox_expose_port`, `sbox_snapshot` and `sbox_set_egress` are left out when the provider lacks the matching capability (`codeInterpreter`, `exposePort`, `snapshot`, `egressControl`).

#### Approval policy

One `SandboxPolicy` governs every tool. Each call resolves to `allow`, `ask` or `deny`.

```ts
import type { SandboxPolicy } from "sbox-sdk/agent-tools";

export const policy: SandboxPolicy = {
  defaults: { mutating: "allow", destructive: "deny" },
  rules: {
    sbox_exec: (input) =>
      String((input as { command?: string }).command).includes("rm -rf")
        ? "ask"
        : "allow",
  },
  forbid: ["sbox_set_egress"],
  onApprovalRequest: async (request) => {
    console.error(`Approve ${request.tool}?`, request.input);
    return false;
  },
  audit: (record) => console.error(record.tool, record.decision),
};
```

- `defaults` sets a decision per risk class: `safe`, `mutating`, `destructive`.
- `rules` overrides one tool and can read the input. It wins over `defaults`.
- `forbid` removes tools entirely, so the model never sees them.
- `onApprovalRequest` answers `ask`. Return `true` to run the call. When it is missing, `ask` runs the call. OpenAI Agents instead pauses the run for your host to approve.
- `audit` sees every decision, which is useful for logs.

Per-sandbox override: `client.create(spec, { policy })` replaces fields of the client-wide policy for that sandbox only. Use it to tighten the policy for an untrusted task.

Without `ai()`, build tools directly:

```ts
import { createSandboxClient } from "sbox-sdk";
import { createSandboxTools } from "sbox-sdk/agent-tools";
import { toAISDKTools } from "sbox-sdk/ai-sdk";

const client = createSandboxClient();
const sandbox = await client.create();
try {
  const specs = createSandboxTools(sandbox, {
    only: ["sbox_exec", "sbox_fs_read"],
  });
  const tools = toAISDKTools(specs);
  console.log(Object.keys(tools));
} finally {
  await sandbox.destroy();
}
```

The agent never needs the sandbox to outlive the task. Destroy it when the task ends.

### Reference: Providers

Import a provider from its own subpath, install its peer package, and pass credentials from the environment. Required variables come first. Without a required value the provider fails with `Unauthorized` or a missing-option error.

```ts
import { createSandboxClient } from "sbox-sdk";
import { daytona } from "sbox-sdk/daytona";

const client = createSandboxClient({
  provider: daytona({ apiKey: process.env.DAYTONA_API_KEY }),
});
const check = await client.verify();
console.log(check.ok);
```

`client.verify()` checks credentials without creating a sandbox. The same check from a shell: `npx sbox-sdk verify <provider>`. Capability tables: `npx sbox-sdk caps <provider>`.

| Provider id | Import | Peer package | Required env | Optional env |
| --- | --- | --- | --- | --- |
| `e2b` | `import { e2b } from "sbox-sdk/e2b"` | `@e2b/code-interpreter` | `E2B_API_KEY` | `E2B_DOMAIN` |
| `daytona` | `import { daytona } from "sbox-sdk/daytona"` | `@daytona/sdk` | `DAYTONA_API_KEY` | `DAYTONA_TARGET` |
| `vercel` | `import { vercel } from "sbox-sdk/vercel"` | `@vercel/sandbox` | `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`, or `VERCEL_OIDC_TOKEN` |  |
| `modal` | `import { modal } from "sbox-sdk/modal"` | `modal` | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | `MODAL_ENVIRONMENT` |
| `docker` | `import { docker } from "sbox-sdk/docker"` | none | none | `DOCKER_HOST` |
| `microsandbox` | `import { microsandbox } from "sbox-sdk/microsandbox"` | `microsandbox` | none | `MSB_IMAGE` |
| `microsandbox-cloud` | `import { microsandboxCloud } from "sbox-sdk/microsandbox-cloud"` | `microsandbox` | `MSB_API_KEY`, or `MSB_PROFILE` | `MSB_API_URL`, `MSB_IMAGE` |
| `agentos` | `import { agentos } from "sbox-sdk/agentos"` | `@rivet-dev/agentos-core` | none |  |
| `tensorlake` | `import { tensorlake } from "sbox-sdk/tensorlake"` | `tensorlake` | `TENSORLAKE_API_KEY` | `TENSORLAKE_PROJECT_ID` |
| `superserve` | `import { superserve } from "sbox-sdk/superserve"` | `@superserve/sdk` | `SUPERSERVE_API_KEY` | `SUPERSERVE_BASE_URL` |
| `sprites` | `import { sprites } from "sbox-sdk/sprites"` | `@fly/sprites` | `SPRITES_TOKEN` | `SPRITES_BASE_URL` |
| `fly` | `import { fly } from "sbox-sdk/fly"` | none | `FLY_API_TOKEN`, `FLY_APP_NAME` | `FLY_REGION` |
| `freestyle` | `import { freestyle } from "sbox-sdk/freestyle"` | `freestyle` | `FREESTYLE_API_KEY` | `FREESTYLE_BASE_URL` |
| `together` | `import { together } from "sbox-sdk/together"` | `together-sandbox` | `TOGETHER_API_KEY` | `TOGETHER_BASE_URL` |
| `upstash-box` | `import { upstashBox } from "sbox-sdk/upstash-box"` | `@upstash/box` | `UPSTASH_BOX_API_KEY` | `UPSTASH_BOX_BASE_URL` |
| `styne` | `import { styne } from "sbox-sdk/styne"` | none | `STYNE_API_KEY` | `STYNE_REGION` |
| `agent37` | `import { agent37 } from "sbox-sdk/agent37"` | none | `AGENT37_API_KEY` | `AGENT37_INSTANCE_TYPE`, `AGENT37_REGION` |
| `boat` | `import { boat } from "sbox-sdk/boat"` | `@boatdev/sdk` | `BOAT_API_KEY` | `BOAT_API_BASE` |
| `instabox` | `import { instabox } from "sbox-sdk/instabox"` | `@insforge/instabox-sdk` | `INSTABOX_API_KEY` | `INSTABOX_API_URL` |
| `baseten` | `import { baseten } from "sbox-sdk/baseten"` | `@basetenlabs/sandbox` | `BASETEN_API_KEY` | `BASETEN_TEAM_ID`, `BASETEN_REGION`, `BASETEN_IMAGE`, `BASETEN_BASE_URL` |
| `buddy` | `import { buddy } from "sbox-sdk/buddy"` | `@buddy-works/sandbox-sdk` | `BUDDY_TOKEN`, `BUDDY_WORKSPACE`, `BUDDY_PROJECT` | `BUDDY_REGION`, `BUDDY_API_URL` |
| `luxor` | `import { luxor } from "sbox-sdk/luxor"` | `@luxorai/sandbox` | `LUXOR_API_KEY`, or `LUXOR_AUTH_TOKEN` | `LUXOR_API_ENDPOINT` |
| `archil` | `import { archil } from "sbox-sdk/archil"` | `disk` | `ARCHIL_API_KEY` | `ARCHIL_REGION`, `ARCHIL_BASE_URL` |
| `boxd` | `import { boxd } from "sbox-sdk/boxd"` | `@boxd-sh/sdk` | `BOXD_API_KEY`, or `BOXD_TOKEN` | `BOXD_ORG`, `BOXD_REGION`, `BOXD_BASE_URL` |
| `maritime` | `import { maritime } from "sbox-sdk/maritime"` | `maritime-sdk` | `MARITIME_API_KEY` | `MARITIME_API_URL` |
| `blaxel` | `import { blaxel } from "sbox-sdk/blaxel"` | `@blaxel/core` | `BL_API_KEY`, `BL_WORKSPACE` |  |
| `beam` | `import { beam } from "sbox-sdk/beam"` | `@beamcloud/beam-js` | `BEAM_TOKEN`, `BEAM_WORKSPACE_ID` |  |
| `railway` | `import { railway } from "sbox-sdk/railway"` | `railway` | `RAILWAY_TOKEN`, or `RAILWAY_API_TOKEN` with `RAILWAY_ENVIRONMENT_ID` |  |
| `northflank` | `import { northflank } from "sbox-sdk/northflank"` | `@northflank/js-client` | `NORTHFLANK_API_TOKEN`, `NORTHFLANK_PROJECT_ID` | `NORTHFLANK_TEAM_ID` |
| `morph` | `import { morph } from "sbox-sdk/morph"` | `morphcloud` | `MORPH_API_KEY` |  |
| `aws-lambda` | `import { awsLambda } from "sbox-sdk/aws-lambda"` | `@aws-sdk/client-lambda-microvms` | `AWS_REGION`, `AWS_LAMBDA_MICROVM_IMAGE_ARN` |  |

Other providers:

- `memory` (`import { memory } from "sbox-sdk/memory"`): in-process, no peer package, no credentials. The default when no provider is given. Use it for tests.
- `cloud` (`import { cloud } from "sbox-sdk/cloud"`): a client for an sbox gateway with one API key. It is async, so `await cloud({ apiKey: process.env.SBOX_API_KEY })`. It reads `SBOX_API_KEY` and optionally `SBOX_BASE_URL`. The hosted gateway is not generally available yet.
- Deprecated, do not use in new code: `cloudflare`, `codesandbox`, `runloop`.

Many providers support different features. Do not assume `code`, `ports`, `snapshots`, `pty` or `network` exist. For exact behavior of one provider, fetch `https://www.sbox-sdk.dev/llms.mdx/adapters/<provider>`.
<!-- sbox:end -->
