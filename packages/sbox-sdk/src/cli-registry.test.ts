import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ENV_OPTIONS, PROVIDER_ENV, PROVIDERS } from "./cli-registry.js";

const here = import.meta.dirname;

/** Source of one adapter: every non-test `.ts` file in `src/<id>/`, live.ts included. */
function adapterSource(id: string): string {
  const dir = join(here, id);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".ts") && !/\.test(-d)?\.ts$/.test(f))
    .map((f) => readFileSync(join(dir, f), "utf-8"))
    .join("\n");
}

describe("PROVIDER_ENV", () => {
  it("covers every CLI provider except cloudflare, plus memory", () => {
    const expected = new Set([
      ...Object.keys(PROVIDERS).filter((id) => id !== "cloudflare"),
      "memory",
    ]);
    expect(new Set(Object.keys(PROVIDER_ENV))).toEqual(expected);
  });

  // `.env.example` must never list a name nobody reads. Each name has to be
  // present in the adapter's own source, which is what makes the list
  // "from the adapter" and not guessed.
  it.each(Object.keys(PROVIDER_ENV))(
    "%s: every env name appears in the adapter source",
    (id) => {
      const spec = PROVIDER_ENV[id];
      const names = [
        ...(spec?.credentials.flat() ?? []),
        ...(spec?.optional ?? []),
        ...(spec?.selfRead ?? []),
      ];
      if (names.length === 0) {
        return;
      }
      const source = adapterSource(id);
      for (const name of names) {
        expect(source, `${id}: ${name}`).toContain(name);
      }
    }
  );

  it.each(Object.keys(PROVIDER_ENV))(
    "%s: selfRead names are read from process.env by the adapter",
    (id) => {
      const source = adapterSource(id);
      for (const name of PROVIDER_ENV[id]?.selfRead ?? []) {
        expect(source, `${id}: ${name}`).toContain(`process.env.${name}`);
      }
    }
  );

  it.each(Object.keys(PROVIDER_ENV))(
    "%s: has a subpath export and, when mapped, matches ENV_OPTIONS",
    (id) => {
      const pkg = JSON.parse(
        readFileSync(join(here, "..", "package.json"), "utf-8")
      ) as { exports: Record<string, unknown> };
      expect(pkg.exports, id).toHaveProperty(`./${id}`);
      expect(existsSync(join(here, id, "index.ts")), id).toBe(true);

      // an option mapped in ENV_OPTIONS must point at a name in this table,
      // or be one of the few documented as not scaffolded
      const known = new Set([
        ...(PROVIDER_ENV[id]?.credentials.flat() ?? []),
        ...(PROVIDER_ENV[id]?.optional ?? []),
        ...(PROVIDER_ENV[id]?.selfRead ?? []),
      ]);
      const unscaffolded = new Set([
        "ARCHIL_REGION",
        "ARCHIL_BASE_URL",
        "MSB_API_URL",
        "MSB_PROFILE",
        "LUXOR_API_ENDPOINT",
        "AWS_REGION",
        "BL_REGION",
        "AGENT37_INSTANCE_TYPE",
        "AGENT37_REGION",
      ]);
      for (const env of Object.values(ENV_OPTIONS[id] ?? {})) {
        expect(
          known.has(env) || unscaffolded.has(env),
          `${id}: ${env} is in ENV_OPTIONS but not in PROVIDER_ENV`
        ).toBe(true);
      }
    }
  );
});
