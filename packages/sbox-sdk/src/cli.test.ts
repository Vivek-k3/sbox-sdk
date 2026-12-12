import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

let out: string;
let cwd: string;

function sbox(...args: string[]) {
  const env = {
    ...process.env,
    E2B_API_KEY: undefined,
    SBOX_NO_BROWSER: "1",
  };
  const r = spawnSync(process.execPath, [join(out, "cli.js"), ...args], {
    cwd,
    encoding: "utf-8",
    env: env as NodeJS.ProcessEnv,
  });
  return { code: r.status, text: `${r.stdout}${r.stderr}` };
}

beforeAll(async () => {
  // Inside the package so the build can resolve ../package.json and node_modules.
  out = await mkdtemp(join(pkgRoot, ".tmp-cli-dist-"));
  cwd = await mkdtemp(join(tmpdir(), "sbox-cli-cwd-"));
  // Build into a scratch dir so the test never touches (or needs) ./dist.
  const build = spawnSync(
    process.execPath,
    [tsc, "-p", "tsconfig.json", "--outDir", out],
    { cwd: pkgRoot, encoding: "utf-8" }
  );
  if (build.status !== 0) {
    throw new Error(`tsc failed: ${build.stdout}${build.stderr}`);
  }
}, 180_000);

afterAll(async () => {
  await rm(out, { force: true, recursive: true });
  await rm(cwd, { force: true, recursive: true });
});

describe("sbox CLI", () => {
  it.each(["constructor", "__proto__"])(
    "reports an unknown provider for inherited key %s",
    (id) => {
      for (const cmd of ["doctor", "caps", "exec"]) {
        const { code, text } = sbox(
          cmd,
          id,
          ...(cmd === "exec" ? ["true"] : [])
        );
        expect(code).toBe(1);
        expect(text).toContain(`unknown provider '${id}'`);
        expect(text).not.toContain("Cannot find module");
      }
    }
  );

  it("does not autoload .env from the cwd", async () => {
    await writeFile(join(cwd, ".env"), "E2B_API_KEY=x\n");
    const { text } = sbox("doctor", "e2b");
    expect(text).toContain("missing E2B_API_KEY");
  });
});
