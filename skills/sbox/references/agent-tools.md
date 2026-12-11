# Agent tools

`ai()` from `sbox-sdk/ai` grafts framework-shaped tools onto `sandbox.tools`. The tools are limited to what the provider supports. Install `zod` and the framework's own package.

| Framework          | Import                                           | Peer package        |
| ------------------ | ------------------------------------------------ | ------------------- |
| Vercel AI SDK      | `import { aiSdk } from "sbox-sdk/ai-sdk"`        | `ai`                |
| Mastra             | `import { mastra } from "sbox-sdk/mastra"`       | `@mastra/core`      |
| OpenAI Agents      | `import { openaiAgents } from "sbox-sdk/openai"` | `@openai/agents`    |
| Anthropic (Claude) | `import { anthropic } from "sbox-sdk/anthropic"` | `@anthropic-ai/sdk` |
| LangChain          | `import { langchain } from "sbox-sdk/langchain"` | `@langchain/core`   |

Use one framework per client.

## Tools

| Tool               | What it does                              | Default decision                  |
| ------------------ | ----------------------------------------- | --------------------------------- |
| `sbox_exec`        | Run a shell command                       | allow                             |
| `sbox_run_code`    | Run code in an interpreter                | allow                             |
| `sbox_fs_read`     | Read a file                               | allow                             |
| `sbox_fs_write`    | Write a file                              | allow                             |
| `sbox_fs_list`     | List a directory                          | allow                             |
| `sbox_fs_remove`   | Delete a file or directory                | ask                               |
| `sbox_expose_port` | Expose a port as a preview URL            | allow                             |
| `sbox_snapshot`    | Create, list, restore or delete snapshots | allow, but restore and delete ask |
| `sbox_lifecycle`   | Info, stop, pause, resume, destroy        | allow, but stop and destroy ask   |
| `sbox_set_egress`  | Change the network policy                 | allow                             |

`sbox_run_code`, `sbox_expose_port`, `sbox_snapshot` and `sbox_set_egress` are left out when the provider lacks the matching capability (`codeInterpreter`, `exposePort`, `snapshot`, `egressControl`).

## Approval policy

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
