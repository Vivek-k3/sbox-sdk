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

agent: Wrote the app to /tmp/app, but the server did not start (see the non-zero exit above; the offline sandbox has no node). The URL shape is real; nothing listens behind it: https://3000-mem_1.memory.local
preview URL: https://3000-mem_1.memory.local (offline: nothing listens behind this URL; set SBOX_PROVIDER=e2b for a real one)
```

## Offline, the URL is a stand-in

`memory()` supports ports, so `sbox_expose_port` returns a preview-shaped URL.
But the in-memory shell cannot run `node`, which is the `[exit 127]` above, so
nothing listens behind that URL; the agent's answer and the `offline:` label
on the preview line both say so. The file, exec, approval and port flow is the
real one. For a URL you can open, install a provider's SDK, set its key, and
point `SBOX_PROVIDER` at it:

```bash
pnpm add @e2b/code-interpreter                              # the provider's own SDK
OPENAI_API_KEY=... SBOX_PROVIDER=e2b E2B_API_KEY=... pnpm start   # or daytona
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
    const input = req.input as { port?: number };
    const allow = req.tool === "sbox_expose_port" && input.port === PORT;
    console.log(`approval ${req.tool} -> ${allow ? "approved" : "denied"}`);
    return allow;
  },
  rules: { sbox_expose_port: () => "ask" },
};
```

The approver here says yes only to the app's own port and denies anything
else, which is still a demo shortcut. A real app should show the request to a
human (a prompt, a Slack button, a review queue) and return their answer.
With a fail-closed policy, an `"ask"` with no approver is a denial, and a
denied call returns a message to the model instead of running; the test
covers that path with a model that asks for the wrong port.

The tool input also takes `private: true`, which exposes the port behind an
access token instead of making the URL public; the approver sees the flag in
`req.input` and can refuse public previews.

The explicit `rules` entry matters because the tool's default risk depends on
your SDK version: once sbox-sdk's privileged risk class lands, it asks by
default, and the rule keeps the example the same on older versions.

## Files

| File                | Role                                                  |
| ------------------- | ----------------------------------------------------- |
| `agent.ts`          | Model choice, policy, the agent loop. `pnpm start`    |
| `scripted-model.ts` | Offline `LanguageModelV2` that replays tool calls     |
| `load-provider.ts`  | Loads `sbox-sdk/<id>` for `SBOX_PROVIDER`             |
| `builder.test.ts`   | Vitest e2e: runs `pnpm start`, plus the no-ports path |
