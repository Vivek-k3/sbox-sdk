/**
 * `.dockerignore` pattern matching. Patterns are relative to the context root,
 * `/`-separated, support `*`, `?`, `[...]` character classes and `**` across
 * directory levels, and `!` negation. A pattern that matches a directory also
 * matches everything under it; the last matching pattern wins.
 */

interface Rule {
  negate: boolean;
  source: string;
  re: RegExp;
}

const REGEXP_META = /[.+^${}()|\\]/g;

/** Compile one dockerignore pattern to a regex matching a path or a parent dir of it. */
function compile(pattern: string): RegExp {
  let p = pattern.replace(/\\/g, "/").replace(/^\.?\//, "");
  p = p.replace(/\/+$/, "");
  let out = "^";
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === "*") {
      if (p[i + 1] === "*") {
        if (p[i + 2] === "/") {
          // `**/` matches zero or more whole segments
          out += "(?:[^/]+/)*";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      let j = i + 1;
      if (p[j] === "!" || p[j] === "^") {
        j++;
      }
      if (p[j] === "]") {
        j++;
      }
      while (j < p.length && p[j] !== "]") {
        j++;
      }
      if (j >= p.length) {
        out += "\\[";
      } else {
        const inner = p
          .slice(i + 1, j)
          .replace(/\\/g, "\\\\")
          .replace(/^!/, "^");
        out += `[${inner}]`;
        i = j;
      }
    } else {
      out += c.replace(REGEXP_META, "\\$&");
    }
  }
  // A match on any ancestor segment excludes the path (dir patterns).
  return new RegExp(`${out}(?:/.*)?$`);
}

/** An ordered `.dockerignore` rule set. */
export class DockerIgnore {
  private readonly rules: Rule[] = [];

  /** Parse the file contents; blank lines and `#` comments are skipped. */
  static parse(text: string): DockerIgnore {
    const ignore = new DockerIgnore();
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line === "" || line.startsWith("#")) {
        continue;
      }
      ignore.add(line);
    }
    return ignore;
  }

  /** Add one pattern (leading `!` negates). */
  add(pattern: string): void {
    const negate = pattern.startsWith("!");
    const body = negate ? pattern.slice(1) : pattern;
    if (body === "") {
      return;
    }
    this.rules.push({ negate, re: compile(body), source: pattern });
  }

  /** True when `rel` (root-relative, `/`-separated, no leading slash) is ignored. */
  ignores(rel: string): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.re.test(rel)) {
        ignored = !rule.negate;
      }
    }
    return ignored;
  }

  get size(): number {
    return this.rules.length;
  }
}

/**
 * Secret-shaped paths never sent to a remote builder, whatever `.dockerignore`
 * says. Covers `.env` files, private keys and `.git` at any depth.
 *
 * `.env` and `.env.*` are protected, with four exceptions for the documented
 * non-secret templates everyone commits on purpose: `.env.example`,
 * `.env.sample`, `.env.template`, `.env.dist`. `.envrc` stays excluded: direnv
 * files routinely `export` real credentials, and a missing `.envrc` in a build
 * context costs nothing.
 */
export const PROTECTED_PATTERNS = [
  "**/.env",
  "**/.env.*",
  "!**/.env.example",
  "!**/.env.sample",
  "!**/.env.template",
  "!**/.env.dist",
  "**/.envrc",
  "**/*.pem",
  "**/*.key",
  "**/id_*",
  "**/.git",
];

const protectedIgnore = DockerIgnore.parse(PROTECTED_PATTERNS.join("\n"));

/** True for paths excluded unconditionally (secret/key material). */
export function isProtectedPath(rel: string): boolean {
  return protectedIgnore.ignores(rel);
}
