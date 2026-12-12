/**
 * A Vercel AI SDK data-analyst agent. The model gets the sandbox tools from
 * `sbox-sdk/ai` + `sbox-sdk/ai-sdk`, uploads a small CSV, runs a script in the
 * sandbox to summarize it, then reads the result file back.
 *
 * Offline by default: a scripted model (`./scripted-model.ts`) plays the agent
 * and the sandbox is `memory()` plus a fake `node` for the one known
 * `summarize.mjs` command (`./offline-provider.ts`), so a model-written
 * command can never reach a host shell.
 *
 * A real model REQUIRES `SBOX_PROVIDER` (`e2b`, `daytona`, `docker`, ...):
 * set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` without one and the example
 * refuses, because model-written commands may only run inside a real sandbox.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { generateText, stepCountIs } from "ai";
import type { LanguageModel } from "ai";
import { createSandboxClient } from "sbox-sdk";
import type { SandboxProvider } from "sbox-sdk";
import { ai } from "sbox-sdk/ai";
import { aiSdk } from "sbox-sdk/ai-sdk";

import { loadProvider } from "./load-provider.js";
import { offlineProvider } from "./offline-provider.js";
import { scriptedModel } from "./scripted-model.js";

type Log = (line: string) => void;

/** The CSV the agent uploads; it sits next to this file. */
const CSV = readFileSync(new URL("sales.csv", import.meta.url), "utf-8");

export const TASK =
  "Upload the sales data below as sales.csv. Write a script that reads it and " +
  "writes summary.json with: row count, total units, total revenue " +
  "(units * unit_price), revenue by region, and the top product by revenue. " +
  "Run the script, then read summary.json back and report the numbers. Use " +
  "relative paths. Use Python or Node, whichever the sandbox has.\n\n" +
  `sales.csv:\n${CSV}`;

export interface Summary {
  rows: number;
  totalRevenue: number;
  totalUnits: number;
  revenueByRegion: Record<string, number>;
  topProduct: { name: string; revenue: number };
}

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
  return [scriptedModel(CSV), "scripted (offline, no key)"];
};

export const run = async (
  log: Log,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ summary: Summary; text: string }> => {
  const [model, modelName] = pickModel(env);
  // A real model writes its own commands; those may only run in a real
  // sandbox, never on this machine. The offline provider is scripted-only.
  if ((env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY) && !env.SBOX_PROVIDER) {
    throw new Error(
      "a real model needs a real sandbox: refusing to run without SBOX_PROVIDER " +
        "(e.g. `pnpm add @e2b/code-interpreter`, then SBOX_PROVIDER=e2b " +
        "E2B_API_KEY=...). The offline sandbox only emulates the scripted " +
        "summarize.mjs command."
    );
  }
  const provider: SandboxProvider = env.SBOX_PROVIDER
    ? await loadProvider(env.SBOX_PROVIDER)
    : offlineProvider();
  log(`model: ${modelName}`);
  log(`sandbox: ${env.SBOX_PROVIDER || "memory (emulated node)"}`);

  const client = createSandboxClient({
    plugins: [
      ai({
        framework: aiSdk(),
        // Reading, writing and running are all this task needs.
        only: ["sbox_exec", "sbox_fs_write", "sbox_fs_read", "sbox_fs_list"],
      }),
    ],
    provider,
    telemetry: false,
  });
  const sandbox = await client.create();
  log("task: summarize sales.csv");
  log("");

  try {
    const result = await generateText({
      model,
      onStepFinish: (step) => {
        for (const call of step.toolCalls) {
          // The CSV and script are long; show the path or command only.
          const input = call.input as Record<string, unknown>;
          log(
            `  call      ${call.toolName} ${String(input.path ?? input.command)}`
          );
        }
        for (const res of step.toolResults) {
          const out = String(res.output).trim().split("\n").join(" ");
          log(`  result    ${out}`);
        }
      },
      prompt: TASK,
      stopWhen: stepCountIs(10),
      system:
        "You are a data analyst with a Linux sandbox. Use the sbox_* tools to do the work. Be brief.",
      tools: sandbox.tools,
    });
    log("");
    log(`agent: ${result.text.trim()}`);
    // Read the file back yourself, not through the model, so what you print is
    // what is on disk.
    const file = await sandbox.files.read("summary.json");
    const summary = JSON.parse(await file.text()) as Summary;
    log(`summary.json: ${JSON.stringify(summary)}`);
    return { summary, text: result.text };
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
