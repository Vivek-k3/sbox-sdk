/**
 * A minimal Vercel AI SDK coding agent. The model gets the sandbox tools from
 * `sbox-sdk/ai` + `sbox-sdk/ai-sdk`, writes a script, runs it, reads what it
 * produced, then tries to delete its work dir. An approval policy stops that
 * last step: in a terminal it asks you, otherwise it says no.
 *
 * Offline by default: a scripted model (`./scripted-model.ts`) plays the agent and the sandbox is `memory()`. Set `OPENAI_API_KEY` or
 * `ANTHROPIC_API_KEY` for a real model, and `SBOX_PROVIDER=docker` (or
 * `e2b`, `daytona`, ...) for a real sandbox.
 */
import { createInterface } from "node:readline/promises";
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
import { scriptedModel } from "./scripted-model.js";

type Log = (line: string) => void;

export const TASK =
  "Write a shell script at /work/hello.sh that creates /work/out/greeting.txt " +
  "containing a one-line greeting, run it, read the file back to check it, " +
  "then clean up by deleting /work. Keep it POSIX sh.";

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

/** Ask on a TTY; deny when nobody is there to answer. */
let approvalQueue: Promise<unknown> = Promise.resolve();
const askHuman = async (req: ApprovalRequest, log: Log): Promise<boolean> => {
  const what = `${req.tool} ${JSON.stringify(req.input)}`;
  if (!process.stdin.isTTY) {
    log(`  approval  ${what} -> denied (no TTY to ask)`);
    return false;
  }
  // Serialize prompts: concurrent tool calls share stdin, so one answer could
  // otherwise be consumed by multiple readline interfaces.
  const previous = approvalQueue;
  const current = (async (): Promise<boolean> => {
    try {
      await previous;
    } catch {
      // previous prompt failure should not block later prompts
    }
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await rl.question(`  approval  allow ${what}? [y/N] `);
      return answer.trim().toLowerCase().startsWith("y");
    } finally {
      rl.close();
    }
  })();
  approvalQueue = (async (): Promise<void> => {
    try {
      await current;
    } catch {
      // keep queue alive
    }
  })();
  return await current;
};

const RISKY_COMMAND = /\b(rm|curl|wget|sudo|dd|mkfs)\b/u;

export const run = async (
  log: Log,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ text: string; denied: number }> => {
  const [model, modelName] = pickModel(env);
  const provider: SandboxProvider = env.SBOX_PROVIDER
    ? await loadProvider(env.SBOX_PROVIDER)
    : memory();
  log(`model: ${modelName}`);
  log(`sandbox: ${env.SBOX_PROVIDER || "memory"}`);

  let denied = 0;
  const policy: SandboxPolicy = {
    // Count every "deny", from a rule or from a human.
    audit: (rec) => {
      if (rec.decision === "deny") {
        denied += 1;
      }
    },
    // Destructive tools (sbox_fs_remove) already default to "ask".
    // Shell commands are "mutating" (allowed), so add a rule for risky ones.
    onApprovalRequest: (req) => askHuman(req, log),
    rules: {
      sbox_exec: (input) =>
        RISKY_COMMAND.test((input as { command: string }).command)
          ? "ask"
          : "allow",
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
          "sbox_fs_remove",
        ],
        policy,
      }),
    ],
    provider,
    telemetry: false,
  });
  const sandbox = await client.create();
  log(`task: ${TASK}`);
  log("");

  try {
    const result = await generateText({
      model,
      onStepFinish: (step) => {
        for (const call of step.toolCalls) {
          log(`  call      ${call.toolName} ${JSON.stringify(call.input)}`);
        }
        for (const res of step.toolResults) {
          const out = String(res.output).trim().split("\n").join(" | ");
          log(`  result    ${out}`);
        }
      },
      prompt: TASK,
      stopWhen: stepCountIs(10),
      system:
        "You are a coding agent with a Linux sandbox. Use the sbox_* tools to do the work. Be brief.",
      tools: sandbox.tools,
    });
    log("");
    log(`agent: ${result.text.trim()}`);
    const left = await sandbox.commands.run("ls /work/out");
    log(`after: /work/out holds ${left.stdout.trim() || "(nothing)"}`);
    return { denied, text: result.text };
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
