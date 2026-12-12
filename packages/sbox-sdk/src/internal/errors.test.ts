/**
 * A missing optional peer surfaces as Node's `Cannot find package '<name>'`
 * from the adapter's lazy `import()`. `SandboxError.wrap` must append the
 * install command `sbox doctor` prints, so the fix is in the error itself.
 */
import { describe, expect, it } from "vitest";

import { memory } from "../memory/index.js";
import { createSandboxClient } from "./client.js";
import { SandboxError } from "./errors.js";
import type { SandboxProvider } from "./types.js";

const MISSING_PEER =
  "Cannot find package '@e2b/code-interpreter' imported from /repo/node_modules/sbox-sdk/dist/e2b/index.js";

describe("SandboxError.wrap", () => {
  it("appends an install hint to a missing-optional-peer error", () => {
    const err = SandboxError.wrap(new Error(MISSING_PEER), "e2b");
    expect(err.code).toBe("Provider");
    expect(err.message).toBe(
      `[sbox] [e2b] ${MISSING_PEER} — run: npm install @e2b/code-interpreter`
    );
  });

  it("hints for CJS 'Cannot find module' package errors too", () => {
    const err = SandboxError.wrap(
      new Error("Cannot find module 'dockerode'"),
      "docker"
    );
    expect(err.message).toContain("— run: npm install dockerode");
  });

  it("does not hint for relative or absolute specifiers", () => {
    for (const spec of ["./nope.js", "../lib/x", "/usr/lib/nope"]) {
      const err = SandboxError.wrap(
        new Error(`Cannot find module '${spec}'`),
        "x"
      );
      expect(err.message).not.toContain("npm install");
    }
  });

  it("leaves unrelated errors untouched", () => {
    const err = SandboxError.wrap(new Error("boom"), "e2b");
    expect(err.message).toBe("[sbox] [e2b] boom");
  });

  it("the hint survives client.create() normalization", async () => {
    const provider: SandboxProvider = {
      ...memory(),
      name: "e2b",
      create: () => Promise.reject(new Error(MISSING_PEER)),
    };
    const client = createSandboxClient({ provider });
    await expect(client.create()).rejects.toThrowError(
      /Cannot find package '@e2b\/code-interpreter'.+— run: npm install @e2b\/code-interpreter$/
    );
    await client.dispose();
  });
});
