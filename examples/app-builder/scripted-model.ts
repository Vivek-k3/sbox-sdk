/**
 * A stand-in for an LLM so the example runs with no key and no network. It
 * replays the tool calls a real model makes for the task in agent.ts. The AI
 * SDK still runs the real loop: it validates each call against the tool's
 * schema, runs the tool in the sandbox, applies the approval policy and feeds
 * the result back.
 *
 * Like a real model, it only calls tools it was offered. A provider without
 * ports never offers `sbox_expose_port`, so the script stops after starting
 * the server and the model says there is no preview URL.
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

export const PORT = 3000;
export const APP_DIR = "/tmp/app";

const INDEX_HTML = `<!doctype html>
<html>
  <head><title>Hello from a sandbox</title></head>
  <body>
    <h1>Hello from a sandbox</h1>
    <p>This page was written and served by an agent.</p>
  </body>
</html>
`;

const SERVER_JS = `const http = require("node:http");
const fs = require("node:fs");

const page = fs.readFileSync(__dirname + "/index.html");
http
  .createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page);
  })
  .listen(${PORT}, "0.0.0.0", () => console.log("listening on ${PORT}"));
`;

/** One tool call per step, then a final answer. `port` is what it exposes. */
const steps = (port: number): Call[] => [
  {
    input: { content: INDEX_HTML, path: `${APP_DIR}/index.html` },
    tool: "sbox_fs_write",
  },
  {
    input: { content: SERVER_JS, path: `${APP_DIR}/server.js` },
    tool: "sbox_fs_write",
  },
  {
    // Run it in the background so the command returns.
    input: {
      command: `cd ${APP_DIR} && nohup node server.js > server.log 2>&1 &`,
    },
    tool: "sbox_exec",
  },
  { input: { port }, tool: "sbox_expose_port" },
];

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

export const scriptedModel = (port = PORT): LanguageModelV2 => {
  const script = steps(port);
  return {
    doGenerate: ({ prompt, tools }) => {
      const offered = new Set(
        (tools ?? []).flatMap((t) => ("name" in t ? [t.name] : []))
      );
      // The step number is how many tool turns the model has already taken.
      const step = prompt.filter((m) => m.role === "assistant").length;
      const next = script[step];
      if (next && offered.has(next.tool)) {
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
      // Like a real model, read the tool results before answering: did the
      // server start (exit 0), and did the expose return a URL?
      const transcript = JSON.stringify(prompt);
      const exits = [...transcript.matchAll(/\[exit (\d+)\]/gu)].map((m) =>
        Number(m[1])
      );
      const last = JSON.stringify(prompt.at(-1)?.content ?? "");
      const url = /https?:\/\/[^\s"\\]+/u.exec(last)?.[0];
      let text: string;
      if (url) {
        text =
          exits.at(-1) === 0
            ? `Wrote the app to ${APP_DIR} and started it on port ${PORT}. Preview: ${url}`
            : `Wrote the app to ${APP_DIR}, but the server did not start (see the non-zero exit above; the offline sandbox has no node). The URL shape is real; nothing listens behind it: ${url}`;
      } else if (/denied/iu.test(last)) {
        text =
          "Exposing the port was not approved, so there is no preview URL.";
      } else {
        text = `Wrote the app to ${APP_DIR}, but this provider has no ports, so I cannot give a preview URL.`;
      }
      return Promise.resolve({
        content: [{ text, type: "text" }],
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
