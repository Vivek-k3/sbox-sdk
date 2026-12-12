/**
 * A stand-in for an LLM so the example runs with no key and no network. It
 * replays the tool calls a real model makes for the task in agent.ts. The AI
 * SDK still runs the real loop: it validates each call against the tool's
 * schema, runs the tool in the sandbox, applies the approval policy and feeds
 * the result back.
 *
 * It implements the AI SDK's `LanguageModelV2` interface directly. The SDK's
 * own `MockLanguageModelV2` (from `ai/test`) does the same, but in ai@5 that
 * entry point imports vitest, so it only loads inside a test runner.
 */
import type { LanguageModel } from "ai";

type LanguageModelV2 = Exclude<LanguageModel, string>;

interface Call {
  tool: string;
  input: Record<string, unknown>;
}

/** The analysis script the "model" writes. Plain Node, no dependencies. */
export const ANALYSIS_SCRIPT = `
import { readFileSync, writeFileSync } from "node:fs";

const [input, output] = process.argv.slice(2);
const [header, ...lines] = readFileSync(input, "utf8").trim().split("\\n");
const cols = header.split(",");
const rows = lines.map((line) => {
  const cells = line.split(",");
  return Object.fromEntries(cols.map((c, i) => [c, cells[i]]));
});

const round = (n) => Math.round(n * 100) / 100;
const revenueByRegion = {};
const revenueByProduct = {};
let totalUnits = 0;
for (const row of rows) {
  const revenue = Number(row.units) * Number(row.unit_price);
  totalUnits += Number(row.units);
  revenueByRegion[row.region] = (revenueByRegion[row.region] ?? 0) + revenue;
  revenueByProduct[row.product] = (revenueByProduct[row.product] ?? 0) + revenue;
}
const rounded = (obj) =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, round(v)]));
const [topProduct, topRevenue] = Object.entries(revenueByProduct).sort(
  (a, b) => b[1] - a[1]
)[0];

writeFileSync(
  output,
  JSON.stringify(
    {
      rows: rows.length,
      totalRevenue: round(Object.values(revenueByRegion).reduce((a, b) => a + b, 0)),
      totalUnits,
      revenueByRegion: rounded(revenueByRegion),
      topProduct: { name: topProduct, revenue: round(topRevenue) },
    },
    null,
    2
  ) + "\\n"
);
console.log("summarized " + rows.length + " rows");
`.trimStart();

/** One tool call per step, then a final answer. `csv` is the file's text. */
const steps = (csv: string): Call[] => [
  { input: { content: csv, path: "sales.csv" }, tool: "sbox_fs_write" },
  {
    input: { content: ANALYSIS_SCRIPT, path: "summarize.mjs" },
    tool: "sbox_fs_write",
  },
  {
    input: { command: "node summarize.mjs sales.csv summary.json" },
    tool: "sbox_exec",
  },
  { input: { path: "summary.json" }, tool: "sbox_fs_read" },
];

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export const scriptedModel = (csv: string): LanguageModelV2 => {
  const script = steps(csv);
  return {
    doGenerate: ({ prompt }) => {
      // The step number is how many tool turns the model has already taken.
      const step = prompt.filter((m) => m.role === "assistant").length;
      const next = script[step];
      if (next) {
        return Promise.resolve({
          content: [
            {
              input: JSON.stringify(next.input),
              toolCallId: `call_${step + 1}`,
              toolName: next.tool,
              type: "tool-call",
            },
          ],
          finishReason: "tool-calls",
          usage,
          warnings: [],
        });
      }
      // Like a real model, read the last tool result before answering.
      const last = JSON.stringify(prompt.at(-1)?.content ?? "");
      const ok = /totalRevenue/u.test(last);
      return Promise.resolve({
        content: [
          {
            text: ok
              ? "Uploaded sales.csv, ran summarize.mjs and read summary.json back. The summary is above."
              : "The analysis did not produce summary.json.",
            type: "text",
          },
        ],
        finishReason: "stop",
        usage,
        warnings: [],
      });
    },
    doStream: () => {
      throw new Error("the scripted model only supports generateText");
    },
    modelId: "scripted",
    provider: "offline",
    specificationVersion: "v2",
    supportedUrls: {},
  };
};
