export const REPO_ROOT: string;
export const SKILL_NAME: string;
export const CODEX_START: string;
export const CODEX_END: string;

export function readSkillSource(root?: string): Promise<Record<string, string>>;
export function parseSkill(markdown: string): {
  body: string;
  meta: Record<string, string>;
};
export function demote(markdown: string, by?: number): string;
export function renderCursorRule(files: Record<string, string>): string;
export function renderCodexBlock(files: Record<string, string>): string;
export function renderGeneratedTs(files: Record<string, string>): string;
export function buildArtifacts(
  root?: string
): Promise<{ content: string; path: string }[]>;
export function compactTables(markdown: string): string;
