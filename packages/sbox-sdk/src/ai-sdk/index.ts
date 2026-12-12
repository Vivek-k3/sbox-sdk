/**
 * `sbox-sdk/ai-sdk` — Vercel AI SDK adapter. Projects the provider-neutral
 * sandbox tool registry into the AI SDK's `tool()` shape, keyed by tool name so
 * the result drops straight into `generateText({ tools })` / `streamText`.
 *
 * Approval: stable `ai` v5 has no `needsApproval` field on a tool, so the
 * `SandboxPolicy` is enforced inside `execute` — `"deny"` short-circuits with a
 * message the model reads, and `"ask"` awaits `policy.onApprovalRequest`. With
 * no approver configured, `"ask"` is denied and the call never runs. For AI SDK v7,
 * `toolApproval()` builds the call-site approval map instead; build the tools
 * with `nativeApproval: true` so `execute` trusts that gate.
 *
 * Peer dependency: `ai` (optional).
 */
import { tool } from "ai";
import type { Tool } from "ai";

import {
  decide,
  enforcePolicy,
  warnIfAskWithoutApprover,
} from "../agent-tools/policy.js";
import { createSandboxTools } from "../agent-tools/registry.js";
import type {
  FrameworkAdapter,
  ToolRunContext,
  ToolSetOptions,
  ToolSpec,
} from "../agent-tools/types.js";
import type { Sandbox } from "../internal/types.js";

export interface AISDKToolOptions extends ToolSetOptions {
  /**
   * Set when you pass `toolApproval(...)` to `generateText` / `streamText`
   * (AI SDK v7 call-site approval). The SDK then gates every `"ask"` call
   * itself and only calls `execute` after a human approved it, so `execute`
   * treats `"ask"` as approved instead of asking `onApprovalRequest` again.
   * `"deny"` is still denied.
   *
   * Only set this together with `toolApproval`: without it, `"ask"` calls run
   * with no one asked.
   */
  nativeApproval?: boolean;
}

/** Options for the `aiSdk()` framework adapter. */
export interface AISDKAdapterOptions {
  /** See {@link AISDKToolOptions.nativeApproval}. */
  nativeApproval?: boolean;
}

/** The AI SDK tool map: `{ [toolName]: Tool }`. */
export type AISDKToolSet = Record<string, Tool>;

interface Resolved {
  specs: ToolSpec[];
  sandbox?: Sandbox;
}

function resolve(source: Sandbox | ToolSpec[], opts: ToolSetOptions): Resolved {
  return Array.isArray(source)
    ? { specs: source }
    : { sandbox: source, specs: createSandboxTools(source, opts) };
}

/**
 * Build AI SDK tools from a live sandbox (capability-gated) or a pre-built
 * `ToolSpec[]`. Hand the result to `generateText({ tools })`.
 */
export function toAISDKTools(
  source: Sandbox | ToolSpec[],
  opts: AISDKToolOptions = {}
): AISDKToolSet {
  const { specs, sandbox } = resolve(source, opts);
  const { policy, nativeApproval = false } = opts;
  if (!nativeApproval) {
    warnIfAskWithoutApprover(policy);
  }
  const tools: AISDKToolSet = {};
  for (const spec of specs) {
    tools[spec.name] = tool({
      description: spec.description,
      execute: async (input, options): Promise<string> => {
        const ctx: ToolRunContext = { sandbox, signal: options.abortSignal };
        const denied = await enforcePolicy(spec, input, ctx, policy, {
          hostApproved: nativeApproval,
        });
        if (denied !== null) {
          return denied;
        }
        const result = await spec.execute(input, ctx);
        return result.text;
      },
      inputSchema: spec.inputSchema,
    });
  }
  return tools;
}

/**
 * The Vercel AI SDK framework adapter for the `ai()` plugin:
 *
 * ```ts
 * import { ai } from "sbox-sdk/ai";
 * import { aiSdk } from "sbox-sdk/ai-sdk";
 *
 * const client = createSandboxClient({ provider: e2b(), plugins: [ai({ framework: aiSdk() })] });
 * const sandbox = await client.create();
 * await generateText({ model, prompt, tools: sandbox.tools });
 * ```
 *
 * With AI SDK v7 call-site approval, use `aiSdk({ nativeApproval: true })` and
 * pass `toolApproval(sandbox, { policy })` to `generateText`.
 */
export function aiSdk(
  adapterOpts: AISDKAdapterOptions = {}
): FrameworkAdapter<AISDKToolSet> {
  return {
    build: (sandbox, opts) =>
      toAISDKTools(sandbox, {
        ...opts,
        nativeApproval: adapterOpts.nativeApproval,
      }),
    name: "ai-sdk",
  };
}

/**
 * AI SDK v7 forward-compat: build the call-site `toolApproval` map
 * (`generateText({ tools, toolApproval })`) from the same policy. Each entry
 * returns `"user-approval"` when the policy says "ask", else `undefined`.
 *
 * Build the tools with `nativeApproval: true` (`toAISDKTools(sandbox, {
 * policy, nativeApproval: true })` or `aiSdk({ nativeApproval: true })`), or
 * their `execute` asks `policy.onApprovalRequest` again and, with none
 * configured, denies the call the human just approved.
 */
export function toolApproval(
  source: Sandbox | ToolSpec[],
  opts: AISDKToolOptions = {}
): Record<string, (input: unknown) => Promise<"user-approval" | undefined>> {
  const { specs, sandbox } = resolve(source, opts);
  const { policy } = opts;
  const map: Record<
    string,
    (input: unknown) => Promise<"user-approval" | undefined>
  > = {};
  for (const spec of specs) {
    map[spec.name] = async (input): Promise<"user-approval" | undefined> =>
      decide(spec, input, { sandbox }, policy) === "ask"
        ? "user-approval"
        : undefined;
  }
  return map;
}
