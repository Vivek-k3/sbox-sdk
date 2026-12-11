import { afterEach, describe, expect, it, vi } from "vitest";

import { createSandboxClient } from "../internal/client.js";
import { memory } from "../memory/index.js";

const nodeMajor = Number(process.versions.node.split(".")[0]);

interface VersionSpec {
  label: string;
  major: 5 | 6 | 7;
  specVersion: "v2" | "v3" | "v4";
  load: () => Promise<Record<string, any>>;
  streamProp: "fullStream" | "stream";
  stopHelperName: "stepCountIs" | "isStepCount";
}

const VERSIONS: VersionSpec[] = [
  {
    label: "AI SDK 5",
    load: () => vi.importActual<Record<string, any>>("ai"),
    major: 5,
    specVersion: "v2",
    stopHelperName: "stepCountIs",
    streamProp: "fullStream",
  },
  {
    label: "AI SDK 6",
    load: () => import("ai-v6"),
    major: 6,
    specVersion: "v3",
    stopHelperName: "stepCountIs",
    streamProp: "fullStream",
  },
  {
    label: "AI SDK 7",
    load: () => import("ai-v7"),
    major: 7,
    specVersion: "v4",
    stopHelperName: "isStepCount",
    streamProp: "stream",
  },
];

function modelUsage(major: 5 | 6 | 7): Record<string, unknown> {
  if (major === 5) {
    return { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  }
  return {
    inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 1, total: 1 },
    outputTokens: { reasoning: 0, text: 1, total: 1 },
  };
}

function modelFinishReason(
  major: 5 | 6 | 7,
  reason: "stop" | "tool-calls"
): unknown {
  return major === 5 ? reason : { raw: reason, unified: reason };
}

async function setupForVersion(spec: VersionSpec) {
  const ai = await spec.load();
  vi.resetModules();
  vi.doMock("ai", () => ai);
  const [{ ai: aiPlugin }, { aiSdk, toAISDKTools, toolApproval }] =
    await Promise.all([import("../ai/index.js"), import("./index.js")]);
  return { ai, aiPlugin, aiSdk, toAISDKTools, toolApproval };
}

function makeScriptedModel(
  spec: VersionSpec,
  filePath: string,
  fileContent: string,
  finalText: string
) {
  let genStep = 0;
  let streamStep = 0;
  const usage = modelUsage(spec.major);
  const inputJson = JSON.stringify({ content: fileContent, path: filePath });
  const doGenerateCalls: any[] = [];
  const doStreamCalls: any[] = [];

  return {
    doGenerate: async (opts: any) => {
      doGenerateCalls.push(opts);
      genStep++;
      if (genStep === 1) {
        return {
          content: [
            {
              input: inputJson,
              toolCallId: "tc-write",
              toolName: "sbox_fs_write",
              type: "tool-call",
            },
          ],
          finishReason: modelFinishReason(spec.major, "tool-calls"),
          usage,
          warnings: [],
        };
      }
      return {
        content: [{ text: finalText, type: "text" }],
        finishReason: modelFinishReason(spec.major, "stop"),
        usage,
        warnings: [],
      };
    },
    doGenerateCalls,
    doStream: async (opts: any) => {
      doStreamCalls.push(opts);
      streamStep++;
      const chunks =
        streamStep === 1
          ? [
              {
                id: "tc-stream",
                toolName: "sbox_fs_write",
                type: "tool-input-start",
              },
              {
                delta: inputJson,
                id: "tc-stream",
                type: "tool-input-delta",
              },
              { id: "tc-stream", type: "tool-input-end" },
              {
                input: inputJson,
                toolCallId: "tc-stream",
                toolName: "sbox_fs_write",
                type: "tool-call",
              },
              {
                finishReason: modelFinishReason(spec.major, "tool-calls"),
                type: "finish",
                usage,
              },
            ]
          : [
              { id: "txt-1", type: "text-start" },
              { delta: finalText, id: "txt-1", type: "text-delta" },
              { id: "txt-1", type: "text-end" },
              {
                finishReason: modelFinishReason(spec.major, "stop"),
                type: "finish",
                usage,
              },
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        }),
      };
    },
    doStreamCalls,
    modelId: `mock-${spec.specVersion}`,
    provider: "mock",
    specificationVersion: spec.specVersion,
    supportedUrls: {},
  };
}

afterEach(() => {
  vi.doUnmock("ai");
  vi.resetModules();
});

for (const spec of VERSIONS) {
  const suite = spec.major >= 7 ? describe.runIf(nodeMajor >= 22) : describe;

  suite(`${spec.label} end-to-end`, () => {
    it("executes sandbox tools through generateText", async () => {
      const { ai, aiPlugin, aiSdk, toAISDKTools } = await setupForVersion(spec);
      const client = createSandboxClient({
        plugins: [aiPlugin({ framework: aiSdk() })],
        provider: memory(),
        telemetry: false,
      });
      const sandbox = await client.create();
      const target = `/tmp/gen-v${spec.major}.txt`;
      const model = makeScriptedModel(
        spec,
        target,
        `hello-v${spec.major}`,
        `wrote-v${spec.major}`
      );

      const result = await ai.generateText({
        model,
        prompt: "Write a file",
        stopWhen: ai[spec.stopHelperName](3),
        tools: sandbox.tools,
      });

      expect(result.text).toBe(`wrote-v${spec.major}`);
      expect(await (await sandbox.files.read(target)).text()).toBe(
        `hello-v${spec.major}`
      );
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(model.doGenerateCalls[0].tools.length).toBeGreaterThan(0);

      // Standalone toAISDKTools also builds a runnable tool set for the same version.
      const standalone = toAISDKTools(sandbox, { only: ["sbox_fs_read"] });
      expect(Object.keys(standalone)).toEqual(["sbox_fs_read"]);
    });

    it("executes sandbox tools through streamText", async () => {
      const { ai, aiPlugin, aiSdk } = await setupForVersion(spec);
      const client = createSandboxClient({
        plugins: [aiPlugin({ framework: aiSdk() })],
        provider: memory(),
        telemetry: false,
      });
      const sandbox = await client.create();
      const target = `/tmp/stream-v${spec.major}.txt`;
      const model = makeScriptedModel(
        spec,
        target,
        `stream-v${spec.major}`,
        `streamed-v${spec.major}`
      );

      const streamRes = ai.streamText({
        model,
        prompt: "Stream write",
        stopWhen: ai[spec.stopHelperName](3),
        tools: sandbox.tools,
      });

      let text = "";
      const toolResults: string[] = [];
      for await (const part of streamRes[spec.streamProp]) {
        if (part.type === "text-delta") {
          text += part.text;
        } else if (part.type === "tool-result") {
          toolResults.push(String(part.output));
        }
      }

      expect(text).toBe(`streamed-v${spec.major}`);
      expect(toolResults).toHaveLength(1);
      expect(toolResults[0]).toContain("Wrote");
      expect(await (await sandbox.files.read(target)).text()).toBe(
        `stream-v${spec.major}`
      );
    });
  });
}

describe.runIf(nodeMajor >= 22)("AI SDK 7 call-site toolApproval", () => {
  it("pauses destructive calls with tool-approval-request and enforces deny inside execute", async () => {
    const v7Spec = VERSIONS.find((v) => v.major === 7)!;
    const { ai, aiPlugin, aiSdk, toolApproval } = await setupForVersion(v7Spec);
    const { MockLanguageModelV4 } = await import("ai-v7/test");

    const client = createSandboxClient({
      plugins: [aiPlugin({ framework: aiSdk() })],
      provider: memory(),
      telemetry: false,
    });
    const sandbox = await client.create();
    await sandbox.files.write("/tmp/protected.txt", "keep");

    const askModel = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            input: JSON.stringify({ path: "/tmp/protected.txt" }),
            toolCallId: "tc-remove",
            toolName: "sbox_fs_remove",
            type: "tool-call",
          },
        ],
        finishReason: modelFinishReason(7, "tool-calls") as any,
        usage: modelUsage(7) as any,
        warnings: [],
      }),
    });

    const askRes = await ai.generateText({
      model: askModel,
      prompt: "Remove /tmp/protected.txt",
      stopWhen: ai.isStepCount(3),
      toolApproval: toolApproval(sandbox),
      tools: sandbox.tools,
    });

    expect(
      askRes.content.some(
        (part: { type: string }) => part.type === "tool-approval-request"
      )
    ).toBe(true);
    expect(await (await sandbox.files.read("/tmp/protected.txt")).text()).toBe(
      "keep"
    );

    // Denied policy short-circuits inside execute() and leaves the file intact.
    const deniedBox = await client.create(undefined, {
      policy: { defaults: { destructive: "deny" } },
    });
    let denyStep = 0;
    const denyModel = new MockLanguageModelV4({
      doGenerate: async () => {
        denyStep++;
        if (denyStep === 1) {
          return {
            content: [
              {
                input: JSON.stringify({ path: "/tmp/protected.txt" }),
                toolCallId: "tc-deny",
                toolName: "sbox_fs_remove",
                type: "tool-call",
              },
            ],
            finishReason: modelFinishReason(7, "tool-calls") as any,
            usage: modelUsage(7) as any,
            warnings: [],
          };
        }
        return {
          content: [{ text: "denied", type: "text" }],
          finishReason: modelFinishReason(7, "stop") as any,
          usage: modelUsage(7) as any,
          warnings: [],
        };
      },
    });

    const denyRes = await ai.generateText({
      model: denyModel,
      prompt: "Remove /tmp/protected.txt",
      stopWhen: ai.isStepCount(3),
      toolApproval: toolApproval(deniedBox, {
        policy: { defaults: { destructive: "deny" } },
      }),
      tools: deniedBox.tools,
    });

    expect(denyRes.text).toBe("denied");
    expect(denyRes.steps[0].toolResults[0].output).toMatch(/Denied by policy/i);
    expect(await (await sandbox.files.read("/tmp/protected.txt")).text()).toBe(
      "keep"
    );
  });
});
