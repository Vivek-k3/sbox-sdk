/**
 * A Vercel AI SDK app-builder agent. The model gets the sandbox tools from
 * `sbox-sdk/ai` + `sbox-sdk/ai-sdk`, writes a tiny web app into the sandbox,
 * starts it in the background, exposes its port and hands back a preview URL.
 *
 * Exposing a port publishes something from the sandbox, so it goes through an
 * approval policy. Here the approver logs and says yes only to the app's own
 * port. A real app should ask a human.
 *
 * Offline by default: a scripted model (`./scripted-model.ts`) plays the agent
 * and the sandbox is `memory()`. memory has ports but cannot run `node`, so
 * the URL is real in shape (`https://3000-mem_1.memory.local`) and nothing
 * listens behind it. Set `SBOX_PROVIDER=e2b` (or `daytona`) and a model key
 * for a live URL. A provider with no ports prints a clear message instead.
 */
import { pathToFileURL } from "node:url";

import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { generateText, stepCountIs } from "ai";
import type { LanguageModel } from "ai";
import { createSandboxClient } from "sbox-sdk";
import type { SandboxProvider } from "sbox-sdk";
import type { ApprovalRequest, SandboxPolicy } from "sbox-sdk/agent-tools";
import { ai } from "sbox-sdk/ai";
import { aiSdk } from "sbox-sdk/ai-sdk";
import { memory } from "sbox-sdk/memory";

import { loadProvider } from "./load-provider.js";
import { APP_DIR, PORT, scriptedModel } from "./scripted-model.js";

type Log = (line: string) => void;

export const TASK =
  `Build a tiny web app in ${APP_DIR}: a Node server (no dependencies) on ` +
  `port ${PORT} that serves an index.html saying "Hello from a sandbox". ` +
  `Start it in the background, expose port ${PORT}, and tell me the preview URL.`;

/** Real model when a key is set, else the scripted one. */
const pickModel = (env: NodeJS.ProcessEnv): [LanguageModel, string] => {
  if (env.OPENAI_API_KEY) {
    const id = env.MODEL || "gpt-5-mini";
    return [openai(id), `openai ${id}`];
  }
  if (env.ANTHROPIC_API_KEY) {
    const id = env.MODEL || "claude-sonnet-5-5";
    return [anthropic(id), `anthropic ${id}`];
  }
  return [scriptedModel(), "scripted (offline, no key)"];
};

/**
 * Demo approver: approve exposing exactly the app's port and log it; deny
 * anything else. A preview URL puts the sandbox on the internet, so a real
 * app should ask a person (a prompt, a Slack button, a review queue) and
 * return their answer here. The tool's `private` input asks for a
 * token-gated URL instead of a public one.
 */
const approver = (log: Log, approved: string[]) => (req: ApprovalRequest) => {
  const input = req.input as { port?: number };
  const allow = req.tool === "sbox_expose_port" && input.port === PORT;
  log(
    `  approval  ${req.tool} ${JSON.stringify(req.input)} -> ${allow ? "approved" : "denied"}`
  );
  if (allow) {
    approved.push(req.tool);
  }
  return allow;
};

export const run = async (
  log: Log,
  env: NodeJS.ProcessEnv = process.env,
  // Injected by the test: a provider without ports, or a model that asks
  // for a port other than PORT.
  overrides: { model?: LanguageModel; provider?: SandboxProvider } = {}
): Promise<{ approved: string[]; previewUrl?: string; text: string }> => {
  const [picked, modelName] = pickModel(env);
  const model = overrides.model ?? picked;
  const provider: SandboxProvider =
    overrides.provider ??
    (env.SBOX_PROVIDER ? await loadProvider(env.SBOX_PROVIDER) : memory());
  log(`model: ${modelName}`);
  log(`sandbox: ${env.SBOX_PROVIDER || "memory"}`);

  const approved: string[] = [];
  const policy: SandboxPolicy = {
    onApprovalRequest: approver(log, approved),
    rules: {
      // Always ask before publishing a port: once sbox-sdk's privileged
      // risk class lands, it asks by default; this explicit rule keeps the
      // example the same on older versions.
      sbox_expose_port: () => "ask",
    },
  };

  const client = createSandboxClient({
    plugins: [
      ai({
        framework: aiSdk(),
        only: [
          "sbox_exec",
          "sbox_fs_write",
          "sbox_fs_read",
          "sbox_fs_list",
          // Left out by the SDK when the provider has no ports.
          "sbox_expose_port",
        ],
        policy,
      }),
    ],
    provider,
    telemetry: false,
  });
  const sandbox = await client.create();
  const hasPorts = sandbox.can("exposePort");
  log(`ports: ${hasPorts ? "supported" : "not supported by this provider"}`);
  log(`task: ${TASK}`);
  log("");

  try {
    const result = await generateText({
      model,
      onStepFinish: (step) => {
        for (const call of step.toolCalls) {
          // File contents are long; show the path or command only.
          const input = call.input as Record<string, unknown>;
          const what = input.path ?? input.command ?? input.port;
          log(`  call      ${call.toolName} ${String(what)}`);
        }
        for (const res of step.toolResults) {
          const out = String(res.output).trim().split("\n").join(" | ");
          log(`  result    ${out}`);
        }
      },
      prompt: TASK,
      stopWhen: stepCountIs(10),
      system:
        "You are a web developer with a Linux sandbox. Use the sbox_* tools to do the work. Be brief.",
      tools: sandbox.tools,
    });
    log("");
    log(`agent: ${result.text.trim()}`);

    // Ask the sandbox, not the model, what got exposed.
    const exposed = hasPorts ? await sandbox.ports?.list() : undefined;
    const previewUrl = exposed?.find((p) => p.port === PORT)?.url;
    if (previewUrl) {
      log(
        env.SBOX_PROVIDER
          ? `preview URL: ${previewUrl}`
          : `preview URL: ${previewUrl} (offline: nothing listens behind this URL; set SBOX_PROVIDER=e2b for a real one)`
      );
    } else if (hasPorts) {
      log("preview URL: none (the port was not exposed)");
    } else {
      log(
        "preview URL: none. This provider has no ports; use one that does (e2b, daytona, ...)."
      );
    }
    return { approved, previewUrl, text: result.text };
  } finally {
    await sandbox.destroy();
  }
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await run((line) => console.log(line));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
