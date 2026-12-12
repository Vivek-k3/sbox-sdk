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

/** An error shaped like Node's own module-resolution failure. */
const notFound = (message: string, code = "ERR_MODULE_NOT_FOUND"): Error =>
  Object.assign(new Error(message), { code });

describe("SandboxError.wrap", () => {
  it("appends an install hint to a missing-optional-peer error", () => {
    const err = SandboxError.wrap(notFound(MISSING_PEER), "e2b");
    expect(err.code).toBe("Provider");
    expect(err.message).toBe(
      `[sbox] [e2b] ${MISSING_PEER} — run: npm install @e2b/code-interpreter`
    );
  });

  it("hints for CJS 'Cannot find module' package errors too", () => {
    const err = SandboxError.wrap(
      notFound("Cannot find module 'dockerode'", "MODULE_NOT_FOUND"),
      "docker"
    );
    expect(err.message).toContain("— run: npm install dockerode");
  });

  it("does not hint for relative or absolute specifiers", () => {
    for (const spec of ["./nope.js", "../lib/x", "/usr/lib/nope"]) {
      const err = SandboxError.wrap(
        notFound(`Cannot find module '${spec}'`, "MODULE_NOT_FOUND"),
        "x"
      );
      expect(err.message).not.toContain("npm install");
    }
  });

  it("does not hint when the words come from somewhere else", () => {
    // A Dockerfile build log or guest stderr, not a failure on this host.
    const err = SandboxError.wrap(
      new Error("Step 4/9: npm ci\nCannot find module 'express'"),
      "docker"
    );
    expect(err.message).not.toContain("npm install express");
  });

  it("reduces a subpath to its package", () => {
    const plain = SandboxError.wrap(
      notFound("Cannot find module 'pkg/sub'", "MODULE_NOT_FOUND"),
      "x"
    );
    expect(plain.message).toMatch(/— run: npm install pkg$/);
    const scoped = SandboxError.wrap(
      notFound("Cannot find module '@scope/pkg/sub/deep'", "MODULE_NOT_FOUND"),
      "x"
    );
    expect(scoped.message).toMatch(/— run: npm install @scope\/pkg$/);
  });

  it("hints for a real failed import on this host", async () => {
    const cause = await import(
      /* @vite-ignore */ `sbox-no-such-peer-${Date.now()}`
    ).catch((e: unknown) => e);
    const err = SandboxError.wrap(cause, "x");
    expect(err.message).toMatch(/— run: npm install sbox-no-such-peer-\d+$/);
  });

  it("leaves unrelated errors untouched", () => {
    const err = SandboxError.wrap(new Error("boom"), "e2b");
    expect(err.message).toBe("[sbox] [e2b] boom");
  });

  it("the hint survives client.create() normalization", async () => {
    const provider: SandboxProvider = {
      ...memory(),
      name: "e2b",
      create: () => Promise.reject(notFound(MISSING_PEER)),
    };
    const client = createSandboxClient({ provider });
    await expect(client.create()).rejects.toThrowError(
      /Cannot find package '@e2b\/code-interpreter'.+— run: npm install @e2b\/code-interpreter$/
    );
    await client.dispose();
  });
});
