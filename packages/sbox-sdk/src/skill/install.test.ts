import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runSkillCommand } from "./command.js";
import {
  CLAUDE_SKILL_FILES,
  CODEX_BLOCK,
  CODEX_END,
  CODEX_START,
  CURSOR_RULE,
} from "./content.generated.js";
import { installSkill } from "./install.js";

let root: string;
let home: string;
let cwd: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sbox-skill-"));
  home = join(root, "home");
  cwd = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(cwd, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { force: true, recursive: true });
});

const read = (path: string): Promise<string> => readFile(path, "utf-8");

const base = () => ({ cwd, force: false, home, project: false });

describe("installSkill: claude", () => {
  it("writes SKILL.md and references under ~/.claude/skills/sbox", async () => {
    const res = await installSkill({ ...base(), targets: ["claude"] });
    expect(res.ok).toBe(true);
    for (const [rel, content] of Object.entries(CLAUDE_SKILL_FILES)) {
      expect(await read(join(home, ".claude", "skills", "sbox", rel))).toBe(
        content
      );
    }
  });

  it("writes into the project with --project", async () => {
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["claude"],
    });
    expect(res.ok).toBe(true);
    expect(await read(join(cwd, ".claude", "skills", "sbox", "SKILL.md"))).toBe(
      CLAUDE_SKILL_FILES["SKILL.md"]
    );
  });

  it("never overwrites without force, and writes nothing", async () => {
    const skillMd = join(home, ".claude", "skills", "sbox", "SKILL.md");
    await mkdir(join(home, ".claude", "skills", "sbox"), { recursive: true });
    await writeFile(skillMd, "mine");
    const res = await installSkill({ ...base(), targets: ["claude"] });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("--force");
      expect(res.error).toContain(skillMd);
    }
    expect(await read(skillMd)).toBe("mine");
    await expect(
      read(
        join(home, ".claude", "skills", "sbox", "references", "providers.md")
      )
    ).rejects.toThrow();
  });

  it("replaces existing files with force and leaves other files alone", async () => {
    const dir = join(home, ".claude", "skills", "sbox");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "mine");
    await writeFile(join(dir, "notes.txt"), "keep");
    const res = await installSkill({
      ...base(),
      force: true,
      targets: ["claude"],
    });
    expect(res.ok).toBe(true);
    expect(await read(join(dir, "SKILL.md"))).toBe(
      CLAUDE_SKILL_FILES["SKILL.md"]
    );
    expect(await read(join(dir, "notes.txt"))).toBe("keep");
    if (res.ok) {
      expect(res.actions.find((a) => a.path.endsWith("SKILL.md"))?.status).toBe(
        "replaced"
      );
    }
  });
});

describe("installSkill: cursor", () => {
  it("needs --project", async () => {
    const res = await installSkill({ ...base(), targets: ["cursor"] });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("--project");
    }
  });

  it("writes .cursor/rules/sbox.mdc", async () => {
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["cursor"],
    });
    expect(res.ok).toBe(true);
    expect(await read(join(cwd, ".cursor", "rules", "sbox.mdc"))).toBe(
      CURSOR_RULE
    );
  });

  it("does not overwrite an existing rule without force", async () => {
    const rule = join(cwd, ".cursor", "rules", "sbox.mdc");
    await mkdir(join(cwd, ".cursor", "rules"), { recursive: true });
    await writeFile(rule, "mine");
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["cursor"],
    });
    expect(res.ok).toBe(false);
    expect(await read(rule)).toBe("mine");
  });
});

describe("installSkill: codex", () => {
  it("creates AGENTS.md in the project with a marked block", async () => {
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["codex"],
    });
    expect(res.ok).toBe(true);
    const text = await read(join(cwd, "AGENTS.md"));
    expect(text.startsWith(CODEX_START)).toBe(true);
    expect(text.trimEnd().endsWith(CODEX_END)).toBe(true);
  });

  it("appends to an existing AGENTS.md without changing its text", async () => {
    const file = join(cwd, "AGENTS.md");
    await writeFile(file, "# Rules\n\nUse tabs.\n");
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["codex"],
    });
    expect(res.ok).toBe(true);
    const text = await read(file);
    expect(text.startsWith("# Rules\n\nUse tabs.\n\n")).toBe(true);
    expect(text).toContain(CODEX_BLOCK.trimEnd());
    if (res.ok) {
      expect(res.actions[0]?.status).toBe("appended");
    }
  });

  it("will not touch an installed block without force, then replaces only it", async () => {
    const file = join(cwd, "AGENTS.md");
    await writeFile(
      file,
      `before\n\n${CODEX_START}\nold block\n${CODEX_END}\n\nafter\n`
    );
    const blocked = await installSkill({
      ...base(),
      project: true,
      targets: ["codex"],
    });
    expect(blocked.ok).toBe(false);
    expect(await read(file)).toContain("old block");

    const forced = await installSkill({
      ...base(),
      force: true,
      project: true,
      targets: ["codex"],
    });
    expect(forced.ok).toBe(true);
    const text = await read(file);
    expect(text).not.toContain("old block");
    expect(text.startsWith("before\n\n")).toBe(true);
    expect(text.trimEnd().endsWith("after")).toBe(true);
    expect(text).toContain(CODEX_BLOCK.trimEnd());
  });

  it("refuses a file with an unmatched marker, even with force", async () => {
    const file = join(cwd, "AGENTS.md");
    await writeFile(file, `${CODEX_START}\nhalf\n`);
    const res = await installSkill({
      ...base(),
      force: true,
      project: true,
      targets: ["codex"],
    });
    expect(res.ok).toBe(false);
    expect(await read(file)).toBe(`${CODEX_START}\nhalf\n`);
  });

  it("uses ~/.codex/AGENTS.md, or CODEX_HOME, without --project", async () => {
    const res = await installSkill({ ...base(), targets: ["codex"] });
    expect(res.ok).toBe(true);
    expect(await read(join(home, ".codex", "AGENTS.md"))).toContain(
      CODEX_START
    );

    const custom = join(root, "codex-home");
    const res2 = await installSkill({
      ...base(),
      codexHome: custom,
      targets: ["codex"],
    });
    expect(res2.ok).toBe(true);
    expect(await read(join(custom, "AGENTS.md"))).toContain(CODEX_START);
  });
});

describe("installSkill: several targets", () => {
  it("writes nothing when one target would overwrite", async () => {
    const rule = join(cwd, ".cursor", "rules", "sbox.mdc");
    await mkdir(join(cwd, ".cursor", "rules"), { recursive: true });
    await writeFile(rule, "mine");
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["claude", "cursor", "codex"],
    });
    expect(res.ok).toBe(false);
    await expect(
      read(join(cwd, ".claude", "skills", "sbox", "SKILL.md"))
    ).rejects.toThrow();
    await expect(read(join(cwd, "AGENTS.md"))).rejects.toThrow();
  });

  it("installs all three", async () => {
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["claude", "cursor", "codex"],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(new Set(res.actions.map((a) => a.target))).toEqual(
        new Set(["claude", "cursor", "codex"])
      );
    }
  });
});

describe("installSkill: offline", () => {
  it("makes no network request", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network used");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const res = await installSkill({
      ...base(),
      project: true,
      targets: ["claude", "cursor", "codex"],
    });
    expect(res.ok).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("runSkillCommand", () => {
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSkillCommand(args, {
      cwd,
      env,
      err: (l) => err.push(l),
      home,
      out: (l) => out.push(l),
    });
    return { code, err: err.join("\n"), out: out.join("\n") };
  };

  it("defaults to claude in the home directory", async () => {
    const res = await run(["install"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain(
      join(home, ".claude", "skills", "sbox", "SKILL.md")
    );
  });

  it("takes --codex --project and honors CODEX_HOME only without --project", async () => {
    const res = await run(["install", "--codex", "--project"], {
      CODEX_HOME: join(root, "elsewhere"),
    });
    expect(res.code).toBe(0);
    expect(await read(join(cwd, "AGENTS.md"))).toContain(CODEX_START);

    const res2 = await run(["install", "--codex"], {
      CODEX_HOME: join(root, "elsewhere"),
    });
    expect(res2.code).toBe(0);
    expect(await read(join(root, "elsewhere", "AGENTS.md"))).toContain(
      CODEX_START
    );
  });

  it("exits 1 with a hint instead of overwriting", async () => {
    expect((await run(["install"])).code).toBe(0);
    const again = await run(["install"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("--force");
    expect((await run(["install", "--force"])).code).toBe(0);
  });

  it("rejects unknown options and subcommands", async () => {
    const bad = await run(["install", "--nope"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("--nope");
    expect((await run([])).code).toBe(1);
    expect((await run(["remove"])).code).toBe(1);
  });

  it("prints help", async () => {
    const res = await run(["--help"]);
    expect(res.code).toBe(0);
    expect(res.out).toContain("--force");
  });
});
