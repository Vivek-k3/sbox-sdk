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
        provider = factory!();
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

  // cloudflare's `binding` is required in its types; this is the untyped call.
  it("cloudflare() explains that a binding is required", async () => {
    const { cloudflare } = (await load("cloudflare")) as {
      cloudflare: unknown;
    };
    expect(() => (cloudflare as () => unknown)()).toThrowError(SandboxError);
    expect(() => (cloudflare as () => unknown)()).toThrowError(/binding/i);
  });
});

/**
 * Adapter directories that export a capability map but are deliberately not
 * in the CLI registry: `memory` is the zero-config in-process default and
 * `cloud` is the hosted gateway, neither is a provider you verify with keys.
 */
const NOT_REGISTERED = new Set(["memory", "cloud"]);

describe("registry completeness", () => {
  const ids = Object.keys(modules)
    .map((path) => /^\.\/([^/]+)\/index\.ts$/.exec(path)?.[1])
    .filter((id): id is string => id !== undefined);

  it("lists every adapter that exports a *_CAPS map", async () => {
    const missing: string[] = [];
    for (const id of ids) {
      if (NOT_REGISTERED.has(id)) {
        continue;
      }
      const mod = await load(id);
      const exportsCaps = Object.keys(mod).some((k) =>
        /^[A-Z0-9_]+_CAPS$/.test(k)
      );
      if (exportsCaps && !(id in PROVIDERS)) {
        missing.push(id);
      }
    }
    expect(missing, "add these to PROVIDERS in registry.ts").toEqual([]);
  });

  it("every registered caps/factory name is a real export", async () => {
    for (const [id, meta] of Object.entries(PROVIDERS)) {
      const mod = await load(id);
      expect(mod[meta.caps], `${id} should export ${meta.caps}`).toBeTypeOf(
        "object"
      );
      expect(
        mod[meta.factory],
        `${id} should export ${meta.factory}`
      ).toBeTypeOf("function");
    }
  });

  it("exclusions are real directories and stay out of PROVIDERS", () => {
    for (const id of NOT_REGISTERED) {
      expect(ids).toContain(id);
      expect(PROVIDERS).not.toHaveProperty(id);
    }
  });
});
