/**
 * The skill is documentation an agent will follow, so these tests hold it to
 * the source: names exist, install targets match their source, and the copy
 * rules hold.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  REPO_ROOT,
  buildArtifacts,
  compactTables,
  parseSkill,
  readSkillSource,
} from "../../scripts/gen-skill.mjs";
import * as generated from "./content.generated.js";

const pkgRoot = join(import.meta.dirname, "..", "..");
const srcRoot = join(pkgRoot, "src");

const text = (path: string): string => readFileSync(path, "utf-8");

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      sourceFiles(path, out);
    } else if (
      path.endsWith(".ts") &&
      !path.endsWith(".test.ts") &&
      !path.endsWith(".test-d.ts") &&
      !path.endsWith("content.generated.ts")
    ) {
      out.push(path);
    }
  }
  return out;
}

const allSource = sourceFiles(srcRoot)
  .map((p) => text(p))
  .join("\n");
const cliSource = text(join(srcRoot, "cli.ts"));
const pkg = JSON.parse(text(join(pkgRoot, "package.json"))) as {
  exports: Record<string, unknown>;
  peerDependencies: Record<string, string>;
};

const files = await readSkillSource();

describe("skill source", () => {
  it("has valid Agent Skills frontmatter", () => {
    const { meta, body } = parseSkill(files["SKILL.md"]!);
    expect(meta.name).toBe("sbox");
    expect(meta.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(meta.name!.length).toBeLessThanOrEqual(64);
    expect(meta.description!.length).toBeGreaterThan(40);
    expect(meta.description!.length).toBeLessThanOrEqual(1024);
    expect(body.startsWith("# ")).toBe(true);
  });

  it("covers the required topics", () => {
    const skill = files["SKILL.md"]!;
    for (const topic of [
      "npm install sbox-sdk",
      "commands.run",
      "files.write",
      "ports?.expose",
      "destroy()",
      "idempotencyKey",
      "failover",
      "onApprovalRequest",
      "QuotaExceeded",
      "NotSupported",
      "Validation",
    ]) {
      expect(skill, topic).toContain(topic);
    }
  });

  it("follows the copy rules", () => {
    const everything = [
      ...Object.values(files),
      ...(["cursor/sbox.mdc", "codex/sbox.md"] as const).map((p) =>
        text(join(REPO_ROOT, "skills", "targets", p))
      ),
    ].join("\n");
    expect(everything).not.toContain("—");
    expect(everything).not.toMatch(
      /never\s+(sells?|resells?|hosts?)|(sells?|resells?|hosts?)\s+compute/i
    );
  });
});

describe("install targets", () => {
  it("are generated from skills/sbox with no drift", async () => {
    for (const { content, path } of await buildArtifacts()) {
      expect(
        text(join(REPO_ROOT, path)),
        `${path} is out of date: run pnpm --filter sbox-sdk gen:skill`
      ).toBe(content);
    }
  });

  it("embed the same content the generated module exports", () => {
    expect(generated.CLAUDE_SKILL_FILES).toEqual(files);
    expect(generated.CURSOR_RULE).toBe(
      text(join(REPO_ROOT, "skills", "targets", "cursor", "sbox.mdc"))
    );
    expect(generated.CODEX_BLOCK).toBe(
      text(join(REPO_ROOT, "skills", "targets", "codex", "sbox.md"))
    );
  });

  it("keep the Cursor rule and Codex block self-contained and small", () => {
    expect(generated.CURSOR_RULE).toMatch(
      /^---\ndescription: .+\nalwaysApply: false\n---\n/
    );
    for (const bundle of [generated.CURSOR_RULE, generated.CODEX_BLOCK]) {
      expect(bundle).not.toContain("references/");
      expect(bundle).toContain("## Reference: Providers");
      expect(bundle).toContain("Reference: Agent tools");
      // Codex reads AGENTS.md up to 32 KiB across all files.
      expect(Buffer.byteLength(bundle)).toBeLessThan(24 * 1024);
    }
    expect(generated.CODEX_BLOCK.startsWith(generated.CODEX_START)).toBe(true);
    expect(generated.CODEX_BLOCK.trimEnd().endsWith(generated.CODEX_END)).toBe(
      true
    );
  });

  it("compact markdown tables without touching code", () => {
    const md =
      "| a   | b |\n| --- | :-: |\n| 1   | 2 |\n\n```\n| x   | y |\n```\n";
    expect(compactTables(md)).toBe(
      "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\n| x   | y |\n```\n"
    );
  });
});

describe("names match the source", () => {
  it("lists every error code from SandboxErrorCode", () => {
    const union = /export type SandboxErrorCode =([\s\S]*?);/.exec(
      text(join(srcRoot, "internal", "errors.ts"))
    )![1]!;
    const codes = [...union.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]!);
    const table = /\|\s*Code\s*\|[\s\S]*?\n\n/.exec(files["SKILL.md"]!)![0];
    const documented = [...table.matchAll(/^\| `([A-Za-z]+)`\s*\|/gm)].map(
      (m) => m[1]!
    );
    expect(documented.length).toBeGreaterThan(5);
    for (const code of documented) {
      expect(codes, code).toContain(code);
    }
    for (const code of ["QuotaExceeded", "NotSupported", "Validation"]) {
      expect(documented).toContain(code);
    }
  });

  it("only mentions sbox CLI commands that exist", () => {
    const used = new Set(
      Object.values(files).flatMap((f) =>
        [...f.matchAll(/npx sbox-sdk ([a-z]+)/g)].map((m) => m[1]!)
      )
    );
    expect(used.size).toBeGreaterThan(0);
    for (const cmd of used) {
      expect(cliSource, cmd).toContain(`case "${cmd}"`);
    }
  });

  it("only imports subpaths the package exports", () => {
    const imports = new Set(
      Object.values(files).flatMap((f) =>
        [...f.matchAll(/from "(sbox-sdk(?:\/[a-z0-9/-]+)?)"/g)].map(
          (m) => m[1]!
        )
      )
    );
    expect(imports.size).toBeGreaterThan(5);
    for (const spec of imports) {
      const key =
        spec === "sbox-sdk" ? "." : `./${spec.slice("sbox-sdk/".length)}`;
      expect(Object.keys(pkg.exports), spec).toContain(key);
    }
  });

  it("only names identifiers that exist in the source", () => {
    const prose = Object.values(files)
      .map((f) => f.replace(/^```[\s\S]*?^```/gm, ""))
      .join("\n");
    const names = new Set<string>();
    for (const [, span] of prose.matchAll(/`([^`\n]+)`/g)) {
      for (const part of span!.split(/[^A-Za-z0-9_]+/)) {
        const codeLike =
          /^[a-z]+[A-Z][A-Za-z0-9]*$/.test(part) ||
          /^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(part) ||
          /^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(part);
        if (codeLike) {
          names.add(part);
        }
      }
    }
    // Not part of this package: vendor SDK, platform and DOM names.
    const external = new Set([
      "askUser",
      "generateText",
      "stepCountIs",
      "toolApproval",
      "streamText",
    ]);
    expect(names.size).toBeGreaterThan(40);
    const missing = [...names].filter(
      (n) => !(external.has(n) || allSource.includes(n))
    );
    expect(missing).toEqual([]);
  });
});

describe("providers reference", () => {
  const providers = files["references/providers.md"]!;
  const rows = [
    ...providers.matchAll(/^\| `([a-z0-9-]+)`\s*\|(.*)\|\s*$/gm),
  ].map(([, id, rest]) => {
    const cells = rest!.split("|").map((c) => c.trim());
    return {
      env: [
        ...`${cells[2]} ${cells[3]}`.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]+)`/g),
      ].map((m) => m[1]!),
      id: id!,
      importCell: cells[0]!,
      peer: cells[1]!.replaceAll("`", ""),
    };
  });

  const registry = (() => {
    const block =
      /const PROVIDERS: Record<string, ProviderMeta> = \{([\s\S]*?)\n\};/.exec(
        cliSource
      )![1]!;
    const out = new Map<string, { factory: string; pkg: string }>();
    for (const m of block.matchAll(
      /"?([a-z0-9-]+)"?: \{\s*caps: "[A-Z0-9_]+",\s*factory: "([A-Za-z0-9]+)",\s*pkg: (?:"([^"]+)"|null),?\s*\}/g
    )) {
      out.set(m[1]!, { factory: m[2]!, pkg: m[3] ?? "none" });
    }
    return out;
  })();

  const deprecated = new Set(["cloudflare", "codesandbox", "runloop"]);

  it("has a row for every CLI provider except the deprecated ones", () => {
    expect(registry.size).toBeGreaterThan(30);
    const documented = new Set(rows.map((r) => r.id));
    for (const id of registry.keys()) {
      if (!deprecated.has(id)) {
        expect(documented, id).toContain(id);
      }
    }
    for (const id of documented) {
      expect(registry.has(id), id).toBe(true);
    }
  });

  it("uses the real factory, subpath and peer package", () => {
    for (const row of rows) {
      const meta = registry.get(row.id)!;
      expect(row.importCell, row.id).toBe(
        `\`import { ${meta.factory} } from "sbox-sdk/${row.id}"\``
      );
      expect(Object.keys(pkg.exports), row.id).toContain(`./${row.id}`);
      expect(row.peer, row.id).toBe(meta.pkg);
      if (meta.pkg !== "none") {
        expect(Object.keys(pkg.peerDependencies), row.id).toContain(meta.pkg);
      }
      const adapter = text(join(srcRoot, row.id, "index.ts"));
      // Declared here, or re-exported (the microsandbox-cloud alias).
      expect(adapter, row.id).toMatch(
        new RegExp(
          `export (?:const|function|async function) ${meta.factory}\\b|export \\{[^}]*\\b${meta.factory}\\b`
        )
      );
    }
  });

  it("names env vars the adapters or the CLI actually read", () => {
    for (const row of rows) {
      const adapterDir = join(srcRoot, row.id);
      const live = readdirSync(adapterDir)
        .filter((n) => n === "live.ts")
        .map((n) => join(adapterDir, n));
      const adapterSource = [...sourceFiles(adapterDir), ...live]
        .map((p) => text(p))
        .join("\n");
      for (const name of row.env) {
        expect(
          adapterSource.includes(name) || cliSource.includes(name),
          `${row.id}: ${name}`
        ).toBe(true);
      }
      if (row.env.length === 0) {
        expect(["docker", "microsandbox", "agentos"]).toContain(row.id);
      }
    }
  });

  it("matches the CLI's own env mapping for required variables", () => {
    const block =
      /const ENV_OPTIONS: Record<string, Record<string, string>> = \{([\s\S]*?)\n\};/.exec(
        cliSource
      )![1]!;
    for (const row of rows) {
      const entry = new RegExp(`\\n  "?${row.id}"?: \\{([^}]*)\\}`).exec(block);
      if (!entry) {
        continue;
      }
      const cliVars = [...entry[1]!.matchAll(/"([A-Z][A-Z0-9_]+)"/g)].map(
        (m) => m[1]!
      );
      for (const name of cliVars) {
        expect(row.env, `${row.id} should list ${name}`).toContain(name);
      }
    }
  });

  it("documents memory and cloud", () => {
    expect(providers).toContain('from "sbox-sdk/memory"');
    expect(providers).toContain('from "sbox-sdk/cloud"');
    expect(providers).toContain("SBOX_API_KEY");
  });
});

describe("repo layout", () => {
  it("replaces the old skills/sbox-sdk folder", () => {
    expect(() => statSync(join(REPO_ROOT, "skills", "sbox-sdk"))).toThrow();
    expect(
      relative(REPO_ROOT, join(REPO_ROOT, "skills", "sbox", "SKILL.md"))
    ).toBe(join("skills", "sbox", "SKILL.md"));
  });
});
