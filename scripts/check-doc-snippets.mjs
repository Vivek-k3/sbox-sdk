#!/usr/bin/env node
// Type-checks every TypeScript code block in the public docs against the SDK's
// real (built) types, so a renamed option or a wrong import path fails CI
// instead of reaching readers.
//
// Sources: apps/web/content/docs/**/*.mdx, README.md, packages/sbox-sdk/README.md
// Blocks:  ```ts, ```typescript, ```tsx (any extra meta after the language is fine)
//
// Opt out of checking for an intentionally partial block, either way:
//   - put `nocheck` in the fence meta:      ```ts nocheck
//   - put a marker on the line before it:   {/* snippet: skip */}   (MDX)
//                                           <!-- snippet: skip -->  (Markdown)
//
// Each block becomes its own module, so top-level await and repeated names
// across blocks both work. Fragments may use the placeholders declared in
// DOC_PRELUDE below (`sandbox`, ...) without declaring them.
//
// Requires the SDK build: `pnpm --filter sbox-sdk build`.
//
// Usage: node scripts/check-doc-snippets.mjs [--filter <substring>] [--keep] [--list]

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SDK_DIR = join(ROOT, "packages/sbox-sdk");
const WEB_DIR = join(ROOT, "apps/web");
// Inside the SDK package so `sbox-sdk` resolves to itself through its own
// `exports` map (dist/*.d.ts, as a consumer sees it), and the provider SDKs the
// docs import (@e2b/code-interpreter, @cloudflare/sandbox, ai, zod, ...) resolve
// from the SDK's devDependencies. node_modules is git-ignored.
const WORK_DIR = join(SDK_DIR, "node_modules/.cache/doc-snippets");

const DOC_ROOTS = [
  join(WEB_DIR, "content/docs"),
  join(ROOT, "README.md"),
  join(SDK_DIR, "README.md"),
];
const LANGS = new Set(["ts", "typescript", "tsx"]);
const SKIP_MARKER =
  /^\s*(?:\{\/\*\s*snippet:\s*skip\s*\*\/\}|<!--\s*snippet:\s*skip\s*-->)\s*$/;
const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)(.*)$/;

// Ambient declarations for names that docs fragments use without declaring, so
// they can be checked without rewriting the page. Everything is a global that a
// snippet's own `import` or `const` shadows, so a snippet that does import (or
// declare) a name is still checked against the real thing. Calls through these
// are typed from the built package, not `any`.
//
//   sandbox / client      a sandbox and client with every capability present
//   createSandboxClient,  the entry point and the provider / plugin factories
//   e2b(), vercel(), ...  that pages show without repeating the import
//   apiKey, token, ...    credentials and ids the prose says to fill in
//   model, readFile, ...  an LLM handle, node:fs readFile, a human-approval hook
const DOC_PRELUDE = `import type { CapabilityMap, Sandbox, SandboxClient } from "sbox-sdk";

type AllNative = { [K in keyof CapabilityMap]: "native" };

declare global {
  const sandbox: Sandbox<AllNative>;
  const client: SandboxClient<AllNative>;

  const createSandboxClient: typeof import("sbox-sdk").createSandboxClient;
  const isRetryableError: typeof import("sbox-sdk").isRetryableError;
  // The built type of e2b() requires an options argument although the runtime
  // (and the docs) allow none. Remove this override once the SDK accepts it.
  const e2b: (
    opts?: Parameters<typeof import("sbox-sdk/e2b").e2b>[0]
  ) => ReturnType<typeof import("sbox-sdk/e2b").e2b>;
  const vercel: typeof import("sbox-sdk/vercel").vercel;
  const docker: typeof import("sbox-sdk/docker").docker;
  const daytona: typeof import("sbox-sdk/daytona").daytona;
  const railway: typeof import("sbox-sdk/railway").railway;
  const buddy: typeof import("sbox-sdk/buddy").buddy;
  const upstashBox: typeof import("sbox-sdk/upstash-box").upstashBox;
  const router: typeof import("sbox-sdk/router").router;
  const ai: typeof import("sbox-sdk/ai").ai;
  const aiSdk: typeof import("sbox-sdk/ai-sdk").aiSdk;

  const apiKey: string;
  const token: string;
  const teamId: string;
  const projectId: string;
  const dockerfile: string;
  const apiToken: string;
  const appName: string;
  const org: { id: string };
  const model: any;
  const readFile: typeof import("node:fs/promises").readFile;
  const askUser: (question: string) => Promise<boolean>;

  /** Worker bindings, as \`wrangler types\` would generate them. */
  interface Env {
    [binding: string]: any;
  }
}
`;

// Packages the docs import that are the reader's own dependencies (an LLM
// provider, an agent framework), not the SDK's. Typed as `any`.
const DOC_AMBIENT_MODULES = `declare module "@ai-sdk/openai";
declare module "@langchain/openai";
declare module "@langchain/langgraph/prebuilt";
`;

function parseArgs(argv) {
  const opts = { filter: undefined, keep: false, list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--keep") {
      opts.keep = true;
    } else if (arg === "--list") {
      opts.list = true;
    } else if (arg === "--filter") {
      i += 1;
      opts.filter = argv[i];
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function* walk(path) {
  if (!existsSync(path)) {
    return;
  }
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.length === 0 && !path.endsWith(".mdx") && !path.endsWith(".md")) {
    return;
  }
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (/\.mdx?$/.test(entry.name)) {
      yield full;
    }
  }
}

function listDocFiles() {
  const files = [];
  for (const root of DOC_ROOTS) {
    if (/\.mdx?$/.test(root)) {
      if (existsSync(root)) {
        files.push(root);
      }
    } else {
      files.push(...walk(root));
    }
  }
  return files.toSorted();
}

/** Pulls the checkable blocks out of one markdown/MDX file. */
function extractSnippets(file) {
  const lines = readFileSync(file, "utf8").split("\n");
  const snippets = [];
  let open;
  let lastNonBlank = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (open) {
      const close = new RegExp(`^\\s*${open.char}{${open.len},}\\s*$`);
      if (close.test(line)) {
        if (open.checked) {
          snippets.push({
            file,
            line: open.startLine,
            lang: open.lang,
            code: open.body.join("\n"),
          });
        }
        open = undefined;
        lastNonBlank = line;
      } else {
        // Drop the fence's own indentation (blocks nested in <Tab> etc.).
        open.body.push(
          line.startsWith(open.indent)
            ? line.slice(open.indent.length)
            : line.trimStart()
        );
      }
      continue;
    }
    const match = FENCE.exec(line);
    if (match) {
      const [, indent, fence, lang, meta] = match;
      const isTs = LANGS.has(lang.toLowerCase());
      const skipped =
        /(^|\s)nocheck(\s|$)/.test(meta) || SKIP_MARKER.test(lastNonBlank);
      open = {
        indent,
        char: fence[0],
        len: fence.length,
        lang: lang.toLowerCase(),
        startLine: i + 1,
        checked: isTs && !skipped,
        body: [],
      };
      continue;
    }
    if (line.trim() !== "") {
      lastNonBlank = line;
    }
  }
  if (open) {
    throw new Error(
      `${relative(ROOT, file)}:${open.startLine}: unterminated code fence`
    );
  }
  return snippets;
}

function writeProject(snippets) {
  rmSync(WORK_DIR, { recursive: true, force: true });
  mkdirSync(WORK_DIR, { recursive: true });
  const byFile = new Map();
  snippets.forEach((snippet, index) => {
    const ext = snippet.lang === "tsx" ? "tsx" : "ts";
    const name = `s${String(index).padStart(4, "0")}.${ext}`;
    // The prelude lives in its own file and `export {}` goes on the last line,
    // so reported line numbers map straight onto the doc.
    writeFileSync(join(WORK_DIR, name), `${snippet.code}\nexport {};\n`);
    byFile.set(name, snippet);
  });
  writeFileSync(join(WORK_DIR, "prelude.d.ts"), DOC_PRELUDE);
  writeFileSync(join(WORK_DIR, "ambient.d.ts"), DOC_AMBIENT_MODULES);
  writeFileSync(
    join(WORK_DIR, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2023", "DOM", "DOM.Iterable"],
          module: "ESNext",
          moduleResolution: "Bundler",
          jsx: "react-jsx",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          esModuleInterop: true,
          resolveJsonModule: true,
          types: ["node"],
        },
        include: ["./*.ts", "./*.tsx"],
      },
      undefined,
      2
    )
  );
  return byFile;
}

/**
 * Runs the compiler through its API rather than the CLI: `tsc` skips semantic
 * checks for the whole program once any file has a syntax error, which would
 * hide real API mismatches behind one broken snippet.
 */
function typeCheck(byFile) {
  const require = createRequire(join(ROOT, "package.json"));
  const ts = require("typescript");
  const configPath = join(WORK_DIR, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    WORK_DIR,
    undefined,
    configPath
  );
  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options,
  });
  const diagnostics = [];
  for (const sourceFile of program.getSourceFiles()) {
    const name = sourceFile.fileName.split("/").at(-1);
    if (!(dirname(sourceFile.fileName) === WORK_DIR && byFile.has(name))) {
      continue;
    }
    diagnostics.push(
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile)
    );
  }
  // Config or global problems (e.g. unresolvable `types`) are not tied to a snippet.
  const global = [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics(),
  ];
  return { ts, diagnostics, global };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (!existsSync(join(SDK_DIR, "dist/index.d.ts"))) {
    console.error(
      "packages/sbox-sdk/dist is missing. Run `pnpm --filter sbox-sdk build` first."
    );
    process.exit(2);
  }
  if (!existsSync(join(SDK_DIR, "node_modules/typescript"))) {
    console.error("Dependencies are missing. Run `pnpm install` first.");
    process.exit(2);
  }

  let snippets = listDocFiles().flatMap(extractSnippets);
  const skippedBlocks = listDocFiles().reduce((n, f) => n + countSkipped(f), 0);
  if (opts.filter) {
    snippets = snippets.filter((s) =>
      relative(ROOT, s.file).includes(opts.filter)
    );
  }
  if (opts.list) {
    for (const s of snippets) {
      console.log(`${relative(ROOT, s.file)}:${s.line}`);
    }
    return;
  }

  const byFile = writeProject(snippets);
  const started = Date.now();
  const { ts, diagnostics, global } = typeCheck(byFile);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);

  const errors = diagnostics
    .filter((d) => d.file)
    .map((d) => {
      const snippet = byFile.get(d.file.fileName.split("/").at(-1));
      const pos = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
      return {
        snippet,
        line: snippet.line + pos.line + 1,
        col: pos.character + 1,
        message: `error TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n    ")}`,
      };
    });
  const other = global
    .map(
      (d) =>
        `error TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`
    )
    .join("\n");

  if (!opts.keep) {
    rmSync(WORK_DIR, { recursive: true, force: true });
  }

  if (errors.length === 0 && !other) {
    console.log(
      `Checked ${snippets.length} doc snippets (${skippedBlocks} skipped) in ${seconds}s: all type-check.`
    );
    return;
  }

  for (const e of errors) {
    console.error(
      `${relative(ROOT, e.snippet.file)}:${e.line}:${e.col} ${e.message}`
    );
  }
  if (other) {
    console.error(other.trimEnd());
  }
  const failingSnippets = [...new Set(errors.map((e) => e.snippet))];
  console.error("\nFailing snippets (fence line):");
  for (const sn of failingSnippets) {
    console.error(`  ${relative(ROOT, sn.file)}:${sn.line}`);
  }
  const failing = failingSnippets.length;
  console.error(
    `\n${errors.length} type errors in ${failing} of ${snippets.length} doc snippets (${seconds}s).\n` +
      "Fix the snippet, or mark an intentionally partial one with `nocheck` in the fence\n" +
      "(```ts nocheck) or a preceding {/* snippet: skip */} line. See scripts/README.md."
  );
  process.exit(1);
}

/** Number of ts blocks left unchecked by an opt-out marker (for the summary). */
function countSkipped(file) {
  const lines = readFileSync(file, "utf8").split("\n");
  let count = 0;
  let inFence = false;
  let lastNonBlank = "";
  for (const line of lines) {
    const match = FENCE.exec(line);
    if (inFence) {
      if (/^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false;
        lastNonBlank = line;
      }
      continue;
    }
    if (match) {
      inFence = true;
      const skipped =
        /(^|\s)nocheck(\s|$)/.test(match[4]) || SKIP_MARKER.test(lastNonBlank);
      if (LANGS.has(match[3].toLowerCase()) && skipped) {
        count += 1;
      }
    } else if (line.trim() !== "") {
      lastNonBlank = line;
    }
  }
  return count;
}

main();
