/**
 * Offline check for the missing-native-binding path. `microsandbox`'s npm
 * package can install while its `@superradcompany/microsandbox-<triple>`
 * platform binary does not (npm's optional-dependency bug) — the adapter must
 * name that package instead of passing through npm's "delete node_modules"
 * advice. Tests that need the failure skip where the binding is present.
 */
import { describe, expect, it } from "vitest";

import { createSandboxClient } from "../index.js";
import { SandboxError } from "../internal/errors.js";
import {
  checkNativeBinding,
  microsandbox,
  microsandboxPlatformPackage,
} from "./index.js";

const binding = checkNativeBinding();

describe("checkNativeBinding", () => {
  it("loads the binding or returns an actionable message", () => {
    if (binding.ok) {
      expect(microsandboxPlatformPackage()).not.toBeUndefined();
    } else {
      expect(binding.message).toMatch(/run: npm install /);
    }
  });
});

describe.skipIf(binding.ok)("missing native binding", () => {
  it("names the platform package in the doctor hint", () => {
    if (binding.ok) {
      return;
    }
    const pkg = microsandboxPlatformPackage();
    if (pkg) {
      expect(binding.message).toContain(`npm install ${pkg}@`);
    }
  });

  it("create() throws a SandboxError naming the platform package", async () => {
    const client = createSandboxClient({ provider: microsandbox() });
    const err = await client.create().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(SandboxError);
    const message = (err as SandboxError).message;
    expect(message).toContain("[microsandbox]");
    expect(message).toContain("npm install @superradcompany/microsandbox-");
    await client.dispose();
  });
});
