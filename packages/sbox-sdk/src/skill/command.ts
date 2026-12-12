/**
 * `sbox skill install [--claude|--cursor|--codex] [--project] [--force]`.
 * Kept apart from cli.ts so it can be tested without running the CLI.
 */
import { homedir } from "node:os";

import { installSkill } from "./install.js";
import type { SkillTarget } from "./install.js";

export interface SkillCommandIO {
  cwd: string;
  /** Read for `CODEX_HOME`. */
  env: Readonly<Record<string, string | undefined>>;
  home?: string;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const SKILL_USAGE =
  "usage: sbox skill install [--claude|--cursor|--codex] [--project] [--force]";

const TARGET_FLAGS: Readonly<Record<string, SkillTarget>> = {
  "--claude": "claude",
  "--codex": "codex",
  "--cursor": "cursor",
};

export async function runSkillCommand(
  rest: readonly string[],
  io: SkillCommandIO
): Promise<number> {
  const [sub, ...flags] = rest;
  if (sub === "--help" || sub === "-h" || sub === "help") {
    io.out(
      [
        SKILL_USAGE,
        "",
        "  Installs the sbox agent skill. No network. Existing files are never",
        "  overwritten without --force.",
        "",
        "  --claude    ~/.claude/skills/sbox/ (default)",
        "  --cursor    .cursor/rules/sbox.mdc in this project (needs --project)",
        "  --codex     ~/.codex/AGENTS.md, as a marked block",
        "  --project   install into this project instead of your home directory:",
        "              .claude/skills/sbox/, .cursor/rules/sbox.mdc, AGENTS.md",
        "  --force     replace files that already exist",
      ].join("\n")
    );
    return 0;
  }
  if (sub !== "install") {
    io.err(`sbox: ${SKILL_USAGE}`);
    return 1;
  }

  const targets: SkillTarget[] = [];
  let project = false;
  let force = false;
  for (const flag of flags) {
    const target = TARGET_FLAGS[flag];
    if (target) {
      if (!targets.includes(target)) {
        targets.push(target);
      }
    } else if (flag === "--project") {
      project = true;
    } else if (flag === "--force") {
      force = true;
    } else {
      io.err(`sbox: unknown option '${flag}'. ${SKILL_USAGE}`);
      return 1;
    }
  }
  if (targets.length === 0) {
    targets.push("claude");
  }

  const home = io.home ?? homedir();
  const codexHome = io.env.CODEX_HOME || undefined;
  const result = await installSkill({
    codexHome,
    cwd: io.cwd,
    force,
    home,
    project,
    targets,
  });
  if (!result.ok) {
    io.err(`sbox: ${result.error}`);
    return 1;
  }
  for (const action of result.actions) {
    io.out(
      `✔ ${action.target.padEnd(6)} ${action.status.padEnd(8)} ${action.path}`
    );
  }
  io.out("\nStart a new agent session if it does not pick the skill up.");
  return 0;
}
