import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SandboxError } from "./internal/errors.js";
import { PROVIDERS } from "./registry.js";
import type { ProviderFactory } from "./registry.js";

declare global {
  interface ImportMeta {
    glob<T>(pattern: string): Record<string, () => Promise<T>>;
  }
}

const modules = import.meta.glob<Record<string, unknown>>("./*/index.ts");

async function load(id: string): Promise<Record<string, unknown>> {
  const loader = modules[`./${id}/index.ts`];
  if (!loader) {
    throw new Error(`no adapter module for '${id}'`);
  }
  return await loader();
}

/**
 * Every provider factory in the CLI registry must tolerate being called with
 * no options (the documented `daytona()` form) and an empty environment:
 * either it returns a provider, or it throws a SandboxError that tells the
 * user what to supply. A TypeError means the factory dereferenced `undefined`.
 */
describe("provider factories with no options", () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = process.env;
    // Keep only what the runtime itself needs; drop every provider credential.
    process.env = {
      PATH: savedEnv.PATH,
      HOME: savedEnv.HOME,
    } as NodeJS.ProcessEnv;
  });

  afterEach(() => {
    process.env = savedEnv;
  });

  for (const [id, meta] of Object.entries(PROVIDERS)) {
    it(`${id}() returns a provider or throws a helpful SandboxError`, async () => {
      const mod = await load(id);
      const factory = mod[meta.factory] as ProviderFactory | undefined;
      expect(factory, `${id} should export ${meta.factory}`).toBeTypeOf(
        "function"
      );

      let provider: unknown;
      try {
        provider = (factory as () => unknown)();
      } catch (error) {
        expect(error).not.toBeInstanceOf(TypeError);
        expect(error).toBeInstanceOf(SandboxError);
        expect((error as SandboxError).message.length).toBeGreaterThan(10);
        return;
      }
      expect(provider).toBeTypeOf("object");
      expect(provider).not.toBeNull();
    });
  }

  it("cloudflare() explains that a binding is required", async () => {
    const { cloudflare } = (await load("cloudflare")) as {
      cloudflare: unknown;
    };
    expect(() => (cloudflare as () => unknown)()).toThrowError(SandboxError);
    expect(() => (cloudflare as () => unknown)()).toThrowError(/binding/i);
  });
});
