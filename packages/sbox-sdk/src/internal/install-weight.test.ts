import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Guards the install weight of `npm install sbox-sdk`.
 *
 * npm resolves every `peerDependencies` entry, even optional ones, by fetching
 * its packument: declaring ~35 provider SDKs cost ~44 registry requests and
 * 12-31 s on a cold cache, for a package with no dependencies. Optional peers
 * are therefore declared in `peerDependenciesMeta` ONLY. npm ignores meta-only
 * entries (fast install), while pnpm (9, 10, 11) still treats them as optional
 * peers and links the SDK the user installed, so the emitted `.d.ts` files and
 * the lazy `import()` calls resolve under strict pnpm (`hoist=false`).
 *
 * The one reason to pay for a real peer is steering: the range keeps a plain
 * `npm install <sdk>` on a version the adapter supports when the registry's
 * `latest` is outside it. Each such peer costs install time (Cloudflare alone
 * adds ~6 requests), so adding one means editing this allowlist on purpose.
 */
const STEERING_PEERS: Record<string, string> = {
  "@basetenlabs/sandbox": "latest is 0.6.x; the adapter targets 0.5.x",
  "@cloudflare/sandbox": "latest is 1.x; the adapter targets 0.12.x",
  ai: "latest is 7.x; the adapter targets 5.x and 6.x",
};

const root = new URL("../../", import.meta.url).pathname;
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "live") {
        out.push(...sourceFiles(path));
      }
    } else if (
      name.endsWith(".ts") &&
      !name.endsWith(".test.ts") &&
      !name.endsWith(".test-d.ts")
    ) {
      out.push(path);
    }
  }
  return out;
}

/** Package names imported by shipped source (static, dynamic and type imports). */
function importedPackages(): Set<string> {
  const builtins = new Set(builtinModules);
  const found = new Set<string>();
  const re = /(?:from\s*|import\s*\(\s*|import\s+)["']([^./"'][^"']*)["']/g;
  for (const file of sourceFiles(join(root, "src"))) {
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) {
        continue;
      }
      for (const m of line.matchAll(re)) {
        const spec = m[1] ?? "";
        if (spec.startsWith("node:") || builtins.has(spec)) {
          continue;
        }
        const parts = spec.split("/");
        found.add(
          spec.startsWith("@")
            ? parts.slice(0, 2).join("/")
            : (parts[0] ?? spec)
        );
      }
    }
  }
  found.delete("sbox-sdk");
  return found;
}

describe("package install weight", () => {
  it("declares peerDependencies only for the allowlisted steering peers", () => {
    const declared = Object.keys(pkg.peerDependencies ?? {}).toSorted();
    expect(
      declared,
      "a new peerDependencies entry slows `npm install sbox-sdk`; " +
        "declare it in peerDependenciesMeta only, or add it to STEERING_PEERS with a reason"
    ).toEqual(Object.keys(STEERING_PEERS).toSorted());
  });

  it("has no runtime dependencies", () => {
    expect(pkg.dependencies ?? {}).toEqual({});
  });

  it("marks every provider SDK optional and keeps a dev dependency for it", () => {
    const meta = pkg.peerDependenciesMeta ?? {};
    expect(Object.keys(meta).length).toBeGreaterThan(0);
    for (const [name, entry] of Object.entries(meta)) {
      expect(entry, name).toEqual({ optional: true });
      expect(
        pkg.devDependencies?.[name],
        `${name} needs a devDependency`
      ).toBeDefined();
    }
  });

  it("lists every package the shipped source imports (so pnpm can resolve it)", () => {
    const meta = new Set(Object.keys(pkg.peerDependenciesMeta ?? {}));
    const missing = [...importedPackages()].filter((name) => !meta.has(name));
    expect(missing, "add these to peerDependenciesMeta (optional)").toEqual([]);
  });
});
