import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PROVIDER_ENV } from "./cli-registry.js";
import {
  checkCredentials,
  detectPackageManager,
  formatInit,
  initProviderIds,
  InitError,
  isInitProvider,
  parseInitArgs,
  renderEnvExample,
  renderSandbox,
  scaffold,
  unsupportedReason,
} from "./init.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "sbox-init-"));
});

afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

const read = (name: string) => readFile(join(dir, name), "utf-8");
const readJson = async (name: string) => JSON.parse(await read(name));

describe("parseInitArgs", () => {
  it("defaults to interactive, no force, ask about install", () => {
    expect(parseInitArgs([])).toEqual({
      force: false,
      install: undefined,
      yes: false,
    });
  });

  it("reads flags and a positional provider", () => {
    expect(
      parseInitArgs(["e2b", "--dir", "app", "-y", "--force", "--install"])
    ).toEqual({
      dir: "app",
      force: true,
      install: true,
      provider: "e2b",
      yes: true,
    });
    expect(parseInitArgs(["--provider", "docker", "--no-install"])).toEqual({
      force: false,
      install: false,
      provider: "docker",
      yes: false,
    });
  });

  it("does not treat Object.prototype names as providers", async () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(isInitProvider(name)).toBe(false);
      expect(unsupportedReason(name)).toBeUndefined();
      expect(checkCredentials(name, {})).toBeNull();
      await expect(scaffold({ dir, provider: name })).rejects.toThrow(
        /unknown provider/
      );
    }
  });

  it("rejects unknown flags, missing values and extra arguments", () => {
    expect(parseInitArgs(["--nope"])).toHaveProperty("error");
    expect(parseInitArgs(["--provider"])).toHaveProperty("error");
    expect(parseInitArgs(["--dir", "--force"])).toHaveProperty("error");
    expect(parseInitArgs(["e2b", "daytona"])).toHaveProperty("error");
  });
});

describe("scaffold: memory", () => {
  it("writes a runnable ESM project into an empty dir", async () => {
    const result = await scaffold({ dir, provider: "memory" });

    const pkg = await readJson("package.json");
    expect(pkg.type).toBe("module");
    expect(pkg.private).toBe(true);
    expect(pkg.scripts).toEqual({ sandbox: "npx tsx sandbox.ts" });

    const code = await read("sandbox.ts");
    expect(code).toContain('import { memory } from "sbox-sdk/memory";');
    expect(code).toContain("provider: memory(),");
    expect(code).toContain("await sandbox.destroy();");

    // nothing to configure, so no env file at all
    expect(existsSync(join(dir, ".env.example"))).toBe(false);
    expect(existsSync(join(dir, ".env"))).toBe(false);

    expect(result.sandboxFile).toBe("sandbox.ts");
    expect(result.runCommand).toBe("npx tsx sandbox.ts");
    expect(result.install?.packages).toEqual(["sbox-sdk"]);
    expect(result.entries.map((e) => [e.file, e.status])).toEqual([
      ["package.json", "created"],
      ["sandbox.ts", "created"],
    ]);
  });
});

describe("scaffold: a provider with a key", () => {
  it("writes .env.example with exact names and no values", async () => {
    const result = await scaffold({ dir, provider: "e2b" });

    const env = await read(".env.example");
    expect(env).toContain("\nE2B_API_KEY=\n");
    expect(env).toContain("# E2B_DOMAIN=");
    // every assignment is empty: the CLI never writes a secret
    for (const line of env.split("\n")) {
      if (/^[A-Z0-9_]+=/.test(line)) {
        expect(line).toMatch(/^[A-Z0-9_]+=$/);
      }
    }

    const code = await read("sandbox.ts");
    expect(code).toContain('import { e2b } from "sbox-sdk/e2b";');
    expect(code).toContain(
      "  provider: e2b({\n    apiKey: process.env.E2B_API_KEY!,\n    domain: process.env.E2B_DOMAIN,\n  }),"
    );
    expect(code).toContain("domain: process.env.E2B_DOMAIN,");

    expect((await readJson("package.json")).scripts).toEqual({
      doctor: "sbox doctor e2b",
      sandbox: "npx tsx --env-file=.env sandbox.ts",
    });
    expect(result.install?.packages).toEqual([
      "sbox-sdk",
      "@e2b/code-interpreter",
    ]);
    expect(result.install).toMatchObject({ args: expect.any(Array) });
    expect(result.envToFill).toEqual(["E2B_API_KEY"]);
    expect(result.runCommand).toBe("npx tsx --env-file=.env sandbox.ts");
  });

  it("never creates or changes .env", async () => {
    await writeFile(join(dir, ".env"), "E2B_API_KEY=keep-me\n");
    await scaffold({ dir, force: true, provider: "e2b" });
    expect(await read(".env")).toBe("E2B_API_KEY=keep-me\n");
  });

  it("creates a .gitignore that ignores .env but keeps .env.example", async () => {
    const result = await scaffold({ dir, provider: "e2b" });
    expect(await read(".gitignore")).toBe(".env\n.env.*\n!.env.example\n");
    expect(result.entries).toContainEqual({
      file: ".gitignore",
      status: "created",
    });
  });

  it("appends to an existing .gitignore and keeps its content", async () => {
    await writeFile(join(dir, ".gitignore"), "node_modules\ndist");
    const result = await scaffold({ dir, provider: "e2b" });
    expect(await read(".gitignore")).toBe(
      "node_modules\ndist\n.env\n.env.*\n!.env.example\n"
    );
    expect(result.entries).toContainEqual({
      detail: "added .env rules",
      file: ".gitignore",
      status: "updated",
    });
  });

  it("leaves a .gitignore that already has the rules alone, even with --force", async () => {
    const mine = "# mine\r\n.env\r\n.env.*\r\n!.env.example\r\n";
    await writeFile(join(dir, ".gitignore"), mine);
    const result = await scaffold({ dir, force: true, provider: "e2b" });
    expect(await read(".gitignore")).toBe(mine);
    expect(result.entries.find((e) => e.file === ".gitignore")?.status).toBe(
      "skipped"
    );
  });

  it("never overwrites a .gitignore with --force", async () => {
    await writeFile(join(dir, ".gitignore"), "keep-me\n");
    await scaffold({ dir, force: true, provider: "e2b" });
    expect(await read(".gitignore")).toMatch(/^keep-me\n\.env\n/);
  });

  it("writes no .gitignore for a provider with no .env", async () => {
    await scaffold({ dir, provider: "memory" });
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
  });

  it("lists credential alternatives and notes", () => {
    expect(renderEnvExample("vercel")).toContain(
      "VERCEL_TOKEN=\nVERCEL_TEAM_ID=\nVERCEL_PROJECT_ID=\n"
    );
    expect(renderEnvExample("vercel")).toContain("# VERCEL_OIDC_TOKEN=");
    expect(renderEnvExample("aws-lambda")).toContain("default AWS credential");
    expect(renderEnvExample("boxd")).toContain("BOXD_API_KEY=\n");
    expect(renderEnvExample("boxd")).toContain("# BOXD_TOKEN=");
  });

  it("only asserts a variable is set when it is the only way in", () => {
    // one credential set: each name is required
    expect(renderSandbox("modal")).toContain("process.env.MODAL_TOKEN_ID!,");
    // alternatives: any of them may be unset
    expect(renderSandbox("boxd")).toContain(
      "apiKey: process.env.BOXD_API_KEY,"
    );
    expect(renderSandbox("boxd")).toContain("token: process.env.BOXD_TOKEN,");
    // the adapter reads these from the environment itself
    expect(renderSandbox("luxor")).toContain("provider: luxor(),");
    expect(renderSandbox("docker")).toContain("provider: docker(),");
  });

  it("uses the factory name from the registry, not the subpath", () => {
    const code = renderSandbox("aws-lambda");
    expect(code).toContain('import { awsLambda } from "sbox-sdk/aws-lambda";');
    expect(renderSandbox("upstash-box")).toContain(
      'import { upstashBox } from "sbox-sdk/upstash-box";'
    );
  });
});

describe("scaffold: safety", () => {
  it("leaves existing files alone without --force", async () => {
    await writeFile(join(dir, "sandbox.ts"), "// mine\n");
    await writeFile(join(dir, ".env.example"), "MINE=\n");
    const result = await scaffold({ dir, provider: "e2b" });

    expect(await read("sandbox.ts")).toBe("// mine\n");
    expect(await read(".env.example")).toBe("MINE=\n");
    const status = Object.fromEntries(
      result.entries.map((e) => [e.file, e.status])
    );
    expect(status["sandbox.ts"]).toBe("skipped");
    expect(status[".env.example"]).toBe("skipped");
  });

  it("overwrites them with --force", async () => {
    await writeFile(join(dir, "sandbox.ts"), "// mine\n");
    await writeFile(join(dir, ".env.example"), "MINE=\n");
    const result = await scaffold({ dir, force: true, provider: "e2b" });

    expect(await read("sandbox.ts")).toContain("sbox-sdk/e2b");
    expect(await read(".env.example")).toContain("E2B_API_KEY=");
    const status = Object.fromEntries(
      result.entries.map((e) => [e.file, e.status])
    );
    expect(status["sandbox.ts"]).toBe("overwritten");
    expect(status[".env.example"]).toBe("overwritten");
  });

  it("creates a missing --dir", async () => {
    const nested = join(dir, "a", "b");
    await scaffold({ dir: nested, provider: "memory" });
    expect(existsSync(join(nested, "sandbox.ts"))).toBe(true);
  });

  it("rejects unknown and unsupported providers without writing", async () => {
    await expect(scaffold({ dir, provider: "nope" })).rejects.toThrow(
      InitError
    );
    await expect(scaffold({ dir, provider: "cloudflare" })).rejects.toThrow(
      /Worker/
    );
    expect(existsSync(join(dir, "package.json"))).toBe(false);
  });
});

describe("scaffold: existing package.json", () => {
  it("adds only missing scripts and keeps everything else", async () => {
    await writeFile(
      join(dir, "package.json"),
      `${JSON.stringify(
        {
          dependencies: { "sbox-sdk": "^0.2.6" },
          name: "mine",
          scripts: { sandbox: "node mine.js", test: "vitest" },
          type: "module",
          version: "9.9.9",
        },
        null,
        4
      )}\n`
    );
    const result = await scaffold({ dir, provider: "daytona" });

    const raw = await read("package.json");
    expect(raw).toContain('    "name": "mine"'); // 4-space indent kept
    const pkg = JSON.parse(raw);
    expect(pkg.version).toBe("9.9.9");
    expect(pkg.scripts.sandbox).toBe("node mine.js"); // not overwritten
    expect(pkg.scripts.test).toBe("vitest");
    expect(pkg.scripts.doctor).toBe("sbox doctor daytona");
    // sbox-sdk is already declared, only the peer is missing
    expect(result.install?.packages).toEqual(["@daytona/sdk"]);
    expect(result.entries[0]).toMatchObject({
      file: "package.json",
      status: "updated",
    });
  });

  it("writes sandbox.mts when the project is not ESM", async () => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "cjs", type: "commonjs" })
    );
    const result = await scaffold({ dir, provider: "memory" });

    expect(existsSync(join(dir, "sandbox.mts"))).toBe(true);
    expect(existsSync(join(dir, "sandbox.ts"))).toBe(false);
    expect(result.runCommand).toBe("npx tsx sandbox.mts");
    expect(result.warnings.join(" ")).toContain('"type": "module"');
    // the user's package.json type is not rewritten
    expect((await readJson("package.json")).type).toBe("commonjs");
  });

  it("copes with a package.json that is not valid JSON", async () => {
    await writeFile(join(dir, "package.json"), "{ nope");
    const result = await scaffold({ dir, provider: "memory" });
    expect(await read("package.json")).toBe("{ nope");
    expect(result.warnings.join(" ")).toContain("not valid JSON");
    expect(existsSync(join(dir, "sandbox.ts"))).toBe(true);
  });

  it("returns no install step when everything is declared", async () => {
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        devDependencies: { "@e2b/code-interpreter": "^2.9.1" },
        dependencies: { "sbox-sdk": "^0.2.6" },
        type: "module",
      })
    );
    const result = await scaffold({ dir, provider: "e2b" });
    expect(result.install).toBeNull();
  });
});

describe("package manager", () => {
  it("follows the lockfile, then the invoking tool, then npm", async () => {
    expect(detectPackageManager(dir, "")).toBe("npm");
    expect(detectPackageManager(dir, "pnpm/9.0.0 npm/? node/v22")).toBe("pnpm");
    await writeFile(join(dir, "yarn.lock"), "");
    expect(detectPackageManager(dir, "pnpm/9.0.0")).toBe("yarn");
  });

  it("builds the right install verb", async () => {
    const npm = await scaffold({ dir, packageManager: "npm", provider: "e2b" });
    expect(npm.install).toMatchObject({
      args: ["install", "sbox-sdk", "@e2b/code-interpreter"],
      command: "npm",
    });
    const pnpm = await scaffold({
      dir,
      force: true,
      packageManager: "pnpm",
      provider: "e2b",
    });
    expect(pnpm.install?.args[0]).toBe("add");
  });
});

describe("every provider", () => {
  it("scaffolds cleanly, with valid TypeScript and no secret values", async () => {
    const ids = initProviderIds();
    expect(ids[0]).toBe("memory");
    expect(ids).not.toContain("cloudflare");

    for (const id of ids) {
      const code = renderSandbox(id);
      const out = ts.transpileModule(code, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
        },
        reportDiagnostics: true,
      });
      expect(out.diagnostics, id).toEqual([]);
      expect(code, id).toContain(`from "sbox-sdk/${id}"`);

      const env = renderEnvExample(id);
      if (env) {
        for (const line of env.split("\n")) {
          expect(line, id).not.toMatch(/^[A-Z0-9_]+=.+/);
        }
      }
    }
  });

  it("lists the same names in .env.example and sandbox.ts", () => {
    for (const id of initProviderIds()) {
      const code = renderSandbox(id);
      const env = renderEnvExample(id) ?? "";
      const used = [...code.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map(
        (m) => m[1]
      );
      for (const name of used) {
        expect(env, `${id} ${name}`).toContain(`${name}=`);
      }
    }
  });
});

describe("checkCredentials", () => {
  it("is null for providers with nothing to configure", () => {
    expect(checkCredentials("memory", {})).toBeNull();
    expect(checkCredentials("docker", {})).toBeNull();
  });

  it("needs every name in a set", () => {
    expect(checkCredentials("modal", { MODAL_TOKEN_ID: "x" })).toEqual({
      missing: [["MODAL_TOKEN_SECRET"]],
      ok: false,
    });
    expect(
      checkCredentials("modal", {
        MODAL_TOKEN_ID: "x",
        MODAL_TOKEN_SECRET: "y",
      })
    ).toEqual({ ok: true, set: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"] });
  });

  it("accepts any complete alternative and treats empty as unset", () => {
    expect(checkCredentials("vercel", { VERCEL_OIDC_TOKEN: "t" })).toEqual({
      ok: true,
      set: ["VERCEL_OIDC_TOKEN"],
    });
    expect(checkCredentials("e2b", { E2B_API_KEY: "" })).toMatchObject({
      ok: false,
    });
  });
});

describe("formatInit", () => {
  it("prints the next commands and the doctor hint", async () => {
    const result = await scaffold({
      dir,
      packageManager: "npm",
      provider: "e2b",
    });
    const text = formatInit(result);
    expect(text).toContain("✔ created sandbox.ts");
    expect(text).toContain("npm install sbox-sdk @e2b/code-interpreter");
    expect(text).toContain("cp .env.example .env");
    expect(text).toContain("npx tsx --env-file=.env sandbox.ts");
    expect(text).toContain("npx sbox-sdk doctor e2b");
    expect(formatInit(result, { installed: true })).not.toContain(
      "npm install"
    );
  });

  it("keeps the memory path to two commands", async () => {
    const result = await scaffold({
      dir,
      packageManager: "npm",
      provider: "memory",
    });
    const next = formatInit(result).split("Next:")[1] ?? "";
    expect(next).toContain("npm install sbox-sdk");
    expect(next).toContain("npx tsx sandbox.ts");
    expect(next).not.toContain(".env");
  });

  it("has an entry for every registry provider", () => {
    expect(Object.keys(PROVIDER_ENV).length).toBeGreaterThan(30);
  });
});
