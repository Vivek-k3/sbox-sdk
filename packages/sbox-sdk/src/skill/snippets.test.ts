/**
 * Every ```ts block in the skill (and in the docs page that repeats it) is
 * extracted and type-checked with `tsc` against this package's own source, so
 * the examples an agent copies cannot name an API that does not exist.
 *
 * A ```ts block is a whole program. A ```ts fragment block is a snippet that
 * runs where `sandbox` (a Sandbox) and `client` (a SandboxClient) are in scope.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, describe, expect, it } from "vitest";

import { REPO_ROOT, readSkillSource } from "../../scripts/gen-skill.mjs";

const run = promisify(execFile);
const pkgRoot = join(import.meta.dirname, "..", "..");

const FRAGMENT_PRELUDE = [
  'import type { Sandbox as __Sandbox, SandboxClient as __SandboxClient } from "sbox-sdk";',
  "declare const sandbox: __Sandbox;",
  "declare const client: __SandboxClient;",
  "",
].join("\n");

interface Snippet {
  source: string;
  index: number;
  code: string;
}

function extract(source: string, markdown: string): Snippet[] {
  const out: Snippet[] = [];
  let index = 0;
  for (const m of markdown.matchAll(
    /^```(ts|typescript)( fragment)?\n([\s\S]*?)^```/gm
  )) {
    index++;
    out.push({
      code: m[2] ? `${FRAGMENT_PRELUDE}${m[3]}` : m[3]!,
      index,
      source,
    });
  }
  return out;
}

const skill = await readSkillSource();
const pages: Record<string, string> = {
  ...skill,
  "apps/web/content/docs/general/skills.mdx": await readFile(
    join(REPO_ROOT, "apps/web/content/docs/general/skills.mdx"),
    "utf-8"
  ),
};
const snippets = Object.entries(pages).flatMap(([name, md]) =>
  extract(name, md)
);

let tmp: string | undefined;

afterAll(async () => {
  if (tmp) {
    await rm(tmp, { force: true, recursive: true });
  }
});

describe("skill code snippets", () => {
  it("finds the snippets", () => {
    expect(snippets.length).toBeGreaterThanOrEqual(10);
    const names = new Set(snippets.map((s) => s.source));
    expect(names).toContain("SKILL.md");
    expect(names).toContain("references/providers.md");
    expect(names).toContain("references/agent-tools.md");
  });

  it("typecheck with tsc against the package source", async () => {
    const cache = join(pkgRoot, "node_modules", ".cache");
    await mkdir(cache, { recursive: true });
    tmp = await mkdtemp(join(cache, "skill-snippets-"));

    const names = new Map<string, Snippet>();
    for (const [i, snippet] of snippets.entries()) {
      const file = `snippet-${String(i).padStart(2, "0")}.mts`;
      names.set(file, snippet);
      await writeFile(join(tmp, file), snippet.code);
    }
    await writeFile(
      join(tmp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          declaration: false,
          declarationMap: false,
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          paths: {
            "sbox-sdk": [join(pkgRoot, "src", "index.ts")],
            "sbox-sdk/*": [join(pkgRoot, "src", "*", "index.ts")],
          },
          rootDir: pkgRoot,
          skipLibCheck: true,
          target: "ES2023",
        },
        extends: join(pkgRoot, "tsconfig.json"),
        include: ["*.mts"],
      })
    );

    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    let output = "";
    try {
      await run(
        process.execPath,
        [tsc, "-p", join(tmp, "tsconfig.json"), "--pretty", "false"],
        {
          cwd: pkgRoot,
          maxBuffer: 16 * 1024 * 1024,
        }
      );
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string };
      output = `${failure.stdout ?? ""}${failure.stderr ?? ""}`;
    }

    // Name the markdown block behind each diagnostic.
    const readable = output.replaceAll(
      /snippet-(\d+)\.mts\((\d+),(\d+)\)/g,
      (_, n: string, line: string) => {
        const snippet = [...names.values()][Number(n)];
        return snippet
          ? `${snippet.source} block ${snippet.index} (line ${line})`
          : _;
      }
    );
    expect(readable).toBe("");
  }, 240_000);
});
