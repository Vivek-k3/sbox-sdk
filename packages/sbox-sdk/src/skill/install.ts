/**
 * Writes the sbox agent skill into a coding agent's config. Offline: the
 * content is embedded in `content.generated.ts`. Nothing is overwritten
 * without `force`.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  CLAUDE_SKILL_FILES,
  CODEX_BLOCK,
  CODEX_END,
  CODEX_START,
  CURSOR_RULE,
  SKILL_NAME,
} from "./content.generated.js";

export type SkillTarget = "claude" | "cursor" | "codex";

export interface InstallOptions {
  targets: readonly SkillTarget[];
  /** Install into the current project instead of the user's home. */
  project: boolean;
  /** Replace files (or the marked AGENTS.md block) that already exist. */
  force: boolean;
  /** The project directory, for `project: true` and for Cursor. */
  cwd: string;
  /** The user's home directory. */
  home: string;
  /** Codex's config directory. Defaults to `<home>/.codex`. */
  codexHome?: string;
}

export interface InstallAction {
  target: SkillTarget;
  path: string;
  /** `created` and `appended` are new content; `replaced` needed `force`. */
  status: "created" | "appended" | "replaced";
}

export type InstallResult =
  | { ok: true; actions: InstallAction[] }
  | { ok: false; error: string };

interface PlannedWrite {
  target: SkillTarget;
  path: string;
  /** Final file contents. */
  content: string;
  /** The file existed, and writing it replaces something of ours. */
  replaces: boolean;
  /** The file existed and we add to it without touching what is there. */
  appends: boolean;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf-8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function planClaude(opts: InstallOptions): Promise<PlannedWrite[]> {
  const root = join(
    opts.project ? opts.cwd : opts.home,
    ".claude",
    "skills",
    SKILL_NAME
  );
  const plans: PlannedWrite[] = [];
  for (const [rel, content] of Object.entries(CLAUDE_SKILL_FILES)) {
    const path = join(root, ...rel.split("/"));
    plans.push({
      appends: false,
      content,
      path,
      replaces: (await readIfExists(path)) !== undefined,
      target: "claude",
    });
  }
  return plans;
}

async function planCursor(opts: InstallOptions): Promise<PlannedWrite[]> {
  const path = join(opts.cwd, ".cursor", "rules", `${SKILL_NAME}.mdc`);
  return [
    {
      appends: false,
      content: CURSOR_RULE,
      path,
      replaces: (await readIfExists(path)) !== undefined,
      target: "cursor",
    },
  ];
}

async function planCodex(
  opts: InstallOptions
): Promise<PlannedWrite[] | string> {
  const path = opts.project
    ? join(opts.cwd, "AGENTS.md")
    : join(opts.codexHome ?? join(opts.home, ".codex"), "AGENTS.md");
  const existing = await readIfExists(path);
  const block = CODEX_BLOCK.trimEnd();
  if (existing === undefined || existing.trim() === "") {
    return [
      {
        appends: false,
        content: `${block}\n`,
        path,
        replaces: false,
        target: "codex",
      },
    ];
  }
  const start = existing.indexOf(CODEX_START);
  const end = existing.indexOf(CODEX_END);
  if (start === -1 && end === -1) {
    // Add to the user's file; their text stays as it is.
    return [
      {
        appends: true,
        content: `${existing.trimEnd()}\n\n${block}\n`,
        path,
        replaces: false,
        target: "codex",
      },
    ];
  }
  if (start === -1 || end < start) {
    return `${path} has an unmatched ${CODEX_START} / ${CODEX_END} marker. Fix it by hand, then run again.`;
  }
  return [
    {
      appends: false,
      content: `${existing.slice(0, start)}${block}${existing.slice(end + CODEX_END.length)}`,
      path,
      replaces: true,
      target: "codex",
    },
  ];
}

/**
 * Install the skill for each target. Checks every target first and writes
 * nothing if any file would be replaced without `force`.
 */
export async function installSkill(
  opts: InstallOptions
): Promise<InstallResult> {
  if (opts.targets.length === 0) {
    return { error: "no install target given", ok: false };
  }
  if (opts.targets.includes("cursor") && !opts.project) {
    return {
      error:
        "Cursor rules live in a project (.cursor/rules). Run this from the project and add --project.",
      ok: false,
    };
  }

  const plans: PlannedWrite[] = [];
  for (const target of new Set(opts.targets)) {
    if (target === "claude") {
      plans.push(...(await planClaude(opts)));
    } else if (target === "cursor") {
      plans.push(...(await planCursor(opts)));
    } else {
      const planned = await planCodex(opts);
      if (typeof planned === "string") {
        return { error: planned, ok: false };
      }
      plans.push(...planned);
    }
  }

  const blocked = plans.filter((p) => p.replaces);
  if (blocked.length > 0 && !opts.force) {
    return {
      error: `already exists, not overwriting without --force:\n${blocked
        .map((p) => `  ${p.path}`)
        .join("\n")}`,
      ok: false,
    };
  }

  const actions: InstallAction[] = [];
  for (const plan of plans) {
    await mkdir(dirname(plan.path), { recursive: true });
    await writeFile(plan.path, plan.content);
    actions.push({
      path: plan.path,
      status: plan.replaces
        ? "replaced"
        : plan.appends
          ? "appended"
          : "created",
      target: plan.target,
    });
  }
  return { actions, ok: true };
}
