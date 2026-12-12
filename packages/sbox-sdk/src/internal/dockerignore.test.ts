import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DockerIgnore, isProtectedPath } from "./dockerignore.js";
import { loadTemplateContext } from "./templates.js";

const dirs: string[] = [];

async function fixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sbox-ctx-"));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  return root;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true })));
});

describe("DockerIgnore", () => {
  it("matches literal names, dir prefixes and single-segment globs", () => {
    const ig = DockerIgnore.parse("build\n*.log\n");
    expect(ig.ignores("build")).toBe(true);
    expect(ig.ignores("build/out.js")).toBe(true);
    expect(ig.ignores("a.log")).toBe(true);
    expect(ig.ignores("x/a.log")).toBe(false); // `*.log` is root-relative
    expect(ig.ignores("a.txt")).toBe(false);
  });

  it("supports ** across segments", () => {
    const ig = DockerIgnore.parse("**/dist\ndocs/**/tmp\n");
    expect(ig.ignores("dist")).toBe(true);
    expect(ig.ignores("a/b/dist")).toBe(true);
    expect(ig.ignores("docs/x/y/tmp/f.md")).toBe(true);
    expect(ig.ignores("docs/a.md")).toBe(false);
  });

  it("honors negation with last-match-wins", () => {
    const ig = DockerIgnore.parse("*.log\n!important.log\n");
    expect(ig.ignores("a.log")).toBe(true);
    expect(ig.ignores("important.log")).toBe(false);
  });

  it("can re-include a path under an excluded directory", () => {
    const ig = DockerIgnore.parse("docs\n!docs/keep.md\n");
    expect(ig.ignores("docs/a.md")).toBe(true);
    expect(ig.ignores("docs/keep.md")).toBe(false);
  });

  it("skips comments and blank lines", () => {
    const ig = DockerIgnore.parse("# comment\n\n  \nfoo\n");
    expect(ig.size).toBe(1);
    expect(ig.ignores("foo")).toBe(true);
    expect(ig.ignores("bar")).toBe(false);
  });
});

describe("isProtectedPath", () => {
  it("flags secret-shaped paths at any depth", () => {
    for (const p of [
      ".env",
      ".env.local",
      "config/.env.production",
      ".envrc",
      "sub/dir/.envrc",
      "server.pem",
      "tls/site.pem",
      "ssh/id_rsa",
      "id_ed25519",
      ".git",
      ".git/config",
      "vendor/x/.git/HEAD",
      "private.key",
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it("lets committed env templates through", () => {
    for (const p of [
      ".env.example",
      ".env.sample",
      ".env.template",
      ".env.dist",
      "config/.env.example",
    ]) {
      expect(isProtectedPath(p), p).toBe(false);
    }
    // Anything else under `.env.*` is still protected.
    for (const p of [".env.local", ".env.production", ".env.examples"]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });

  it("leaves ordinary files alone", () => {
    for (const p of [
      "Dockerfile",
      "src/index.ts",
      "environment.ts",
      "keys.json",
    ]) {
      expect(isProtectedPath(p), p).toBe(false);
    }
    // `id_*` also catches public halves; shipping them is pointless anyway.
    expect(isProtectedPath("id_rsa.pub")).toBe(true);
  });
});

describe("loadTemplateContext", () => {
  it("always excludes protected paths even with no .dockerignore", async () => {
    const root = await fixture({
      ".env": "KEY=secret",
      ".env.local": "x",
      ".envrc": "export KEY=secret",
      ".env.example": "KEY=",
      "config/.env.template": "KEY=",
      Dockerfile: "FROM scratch\n",
      "server.pem": "pem",
      "tls/site.key": "key",
      ".ssh/id_rsa": "rsa",
      "src/app.ts": "code",
    });
    const map = await loadTemplateContext(root);
    expect([...map.keys()].toSorted()).toEqual([
      ".env.example",
      "Dockerfile",
      "config/.env.template",
      "src/app.ts",
    ]);
  });

  it("reports excluded paths and reasons", async () => {
    const root = await fixture({
      ".env": "KEY=secret",
      Dockerfile: "FROM scratch\n",
      "cache/tmp.bin": "x",
      ".dockerignore": "cache\n",
      "node_modules/pkg/index.js": "x",
    });
    const excluded: { path: string; reason: string }[] = [];
    const map = await loadTemplateContext(root, {
      onExcluded: (path, reason) => excluded.push({ path, reason }),
    });
    expect([...map.keys()].toSorted()).toEqual([".dockerignore", "Dockerfile"]);
    expect(excluded).toContainEqual({ path: ".env", reason: "protected" });
    expect(excluded).toContainEqual({ path: "cache/", reason: "dockerignore" });
    expect(excluded).toContainEqual({
      path: "node_modules/",
      reason: "ignored-dir",
    });
  });

  it("honors wildcard and negation .dockerignore lines", async () => {
    const root = await fixture({
      ".dockerignore": "*.log\ndebug/*.txt\n!debug/keep.txt\n",
      Dockerfile: "FROM scratch\n",
      "a.log": "1",
      "debug/tmp.txt": "2",
      "debug/keep.txt": "3",
    });
    const map = await loadTemplateContext(root);
    expect([...map.keys()].toSorted()).toEqual([
      ".dockerignore",
      "Dockerfile",
      "debug/keep.txt",
    ]);
  });

  it("cannot re-include under an excluded directory (docker semantics)", async () => {
    const root = await fixture({
      ".dockerignore": "debug/\n!debug/keep.txt\n",
      Dockerfile: "FROM scratch\n",
      "debug/keep.txt": "3",
    });
    const map = await loadTemplateContext(root);
    expect([...map.keys()].toSorted()).toEqual([".dockerignore", "Dockerfile"]);
  });

  it("cannot re-include protected paths via negation", async () => {
    const root = await fixture({
      ".dockerignore": "!*.pem\n",
      Dockerfile: "FROM scratch\n",
      "server.pem": "pem",
    });
    const map = await loadTemplateContext(root);
    expect([...map.keys()].toSorted()).toEqual([".dockerignore", "Dockerfile"]);
  });

  it("passes map contexts through untouched", async () => {
    const map = await loadTemplateContext({ "a.txt": "x" });
    expect(new TextDecoder().decode(map.get("a.txt"))).toBe("x");
  });
});
