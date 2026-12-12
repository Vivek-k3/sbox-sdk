# App builder

A Vercel AI SDK agent that writes a tiny web app into a sandbox, starts it, exposes its port, and prints the preview URL, using the tools from `sbox-sdk/ai` + `sbox-sdk/ai-sdk`.
Exposing a port publishes the sandbox, so it goes through an approval policy.

From a fresh clone, install and build the SDK once, then run the example:

```bash
pnpm install
pnpm --filter sbox-sdk build
cd examples/app-builder
pnpm start
```

No LLM key needed: offline, a scripted model plays the agent and the sandbox
is `memory()`.

## Output

```text
model: scripted (offline, no key)
sandbox: memory
ports: supported
task: Build a tiny web app in /tmp/app: a Node server (no dependencies) on port 3000 that serves an index.html saying "Hello from a sandbox". Start it in the background, expose port 3000, and tell me the preview URL.

  call      sbox_fs_write /tmp/app/index.html
  result    Wrote 192 bytes to /tmp/app/index.html
  call      sbox_fs_write /tmp/app/server.js
  result    Wrote 310 bytes to /tmp/app/server.js
  call      sbox_exec cd /tmp/app && nohup node server.js > server.log 2>&1 &
  result    [exit 127]
  approval  sbox_expose_port {"port":3000} -> approved
  call      sbox_expose_port 3000
  result    Exposed port 3000 at https://3000-mem_1.memory.local

agent: Wrote the app to /tmp/app and started it on port 3000 (see the exit code above). Preview: https://3000-mem_1.memory.local
preview URL: https://3000-mem_1.memory.local
```

## Offline, the URL is a stand-in

`memory()` supports ports, so `sbox_expose_port` returns a preview-shaped URL.
But the in-memory shell cannot run `node`, which is the `[exit 127]` above, so
nothing listens behind that URL. The file, exec, approval and port flow is the
real one. For a URL you can open, use a provider with real ports:

```bash
OPENAI_API_KEY=... SBOX_PROVIDER=e2b pnpm start       # or daytona
```

## A provider with no ports

If the provider has no ports, the SDK leaves `sbox_expose_port` out of the tool
set. The model is never offered it, and the example prints:

```text
ports: not supported by this provider
...
preview URL: none. This provider has no ports; use one that does (e2b, daytona, ...).
```

The test covers this path with a `memory()` whose `exposePort` capability is
switched off.

## Approval policy

Publishing a port puts the sandbox on the internet, so the policy asks first:

```ts
const policy: SandboxPolicy = {
  onApprovalRequest: (req) => {
    console.log(`approval ${req.tool}`);
    return true; // demo only: a real app asks a person here
  },
  rules: { sbox_expose_port: () => "ask" },
};
```

The approver here logs and approves, which is only fine for a demo. A real app
should show the request to a human (a prompt, a Slack button, a review queue)
and return their answer. With a fail-closed policy, an `"ask"` with no approver
is a denial, and a denied call returns a message to the model instead of
running. The explicit `rules` entry matters because the tool's default risk
depends on your SDK version; a policy that classes `sbox_expose_port` as
`privileged` asks for it by default, and the rule gives the same result on
either.

## Files

| File                | Role                                                  |
| ------------------- | ----------------------------------------------------- |
| `agent.ts`          | Model choice, policy, the agent loop. `pnpm start`    |
| `scripted-model.ts` | Offline `LanguageModelV2` that replays tool calls     |
| `load-provider.ts`  | Loads `sbox-sdk/<id>` for `SBOX_PROVIDER`             |
| `builder.test.ts`   | Vitest e2e: runs `pnpm start`, plus the no-ports path |
