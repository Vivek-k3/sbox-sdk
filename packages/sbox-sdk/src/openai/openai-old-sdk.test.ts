import { describe, expect, it, vi } from "vitest";

import type { ToolSpec } from "../agent-tools/types.js";
import { SandboxError } from "../internal/errors.js";
import { toOpenAITools } from "./index.js";

// Simulate @openai/agents 0.3.x, which the peer range admits (so npm can
// resolve it next to @cloudflare/sandbox 0.12) but which rejects
// optional-without-nullable fields in strict schemas.
vi.mock("@openai/agents", () => ({
  tool: () => {
    throw new Error(
      "Unable to convert the provided Zod schema to JSON Schema. Zod field at `properties/name` uses `.optional()` without `.nullable()`"
    );
  },
}));

describe("toOpenAITools on an old @openai/agents", () => {
  it("throws an actionable upgrade error and keeps the original cause", () => {
    const spec = { description: "x", name: "sbox_exec" } as unknown as ToolSpec;
    let caught: unknown;
    try {
      toOpenAITools([spec]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SandboxError);
    const err = caught as SandboxError;
    expect(err.code).toBe("Validation");
    expect(err.message).toContain("@openai/agents >=0.12");
    expect(err.message).toContain("sbox_exec");
    expect((err.cause as Error).message).toContain(".optional()");
  });
});
