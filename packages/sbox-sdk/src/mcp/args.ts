/**
 * Argument parsing and environment handling for `sbox mcp`. Kept separate
 * from `cli.ts` (which self-executes on import) so it can be unit-tested.
 */

export interface McpArgs {
  allowDestructive: boolean;
  allowExisting: boolean;
  allowPrivileged: boolean;
  keepAlive: boolean;
  /** First non-flag argument, wherever it appeared on the command line. */
  provider?: string;
  tools?: string;
}

const BOOL_FLAGS = new Set([
  "--allow-destructive",
  "--allow-existing",
  "--allow-privileged",
  "--keep-alive",
]);
const VALUE_FLAGS = new Set(["--tools"]);

/**
 * Parse `sbox mcp`'s arguments. The provider is the first non-flag argument
 * wherever it appears; a second positional or an unrecognized flag is an
 * error (never silently dropped — `sbox mcp --keep-alive e2b` must still
 * pick `e2b`).
 */
export function parseMcpArgs(rest: readonly string[]): McpArgs {
  const out: McpArgs = {
    allowDestructive: false,
    allowExisting: false,
    allowPrivileged: false,
    keepAlive: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (BOOL_FLAGS.has(flag)) {
      if (eq !== -1) {
        throw new Error(`sbox mcp: ${flag} does not take a value`);
      }
      if (flag === "--allow-existing") {
        out.allowExisting = true;
      } else if (flag === "--allow-privileged") {
        out.allowPrivileged = true;
      } else if (flag === "--allow-destructive") {
        out.allowDestructive = true;
      } else {
        out.keepAlive = true;
      }
    } else if (VALUE_FLAGS.has(flag)) {
      const value = eq === -1 ? rest[++i] : arg.slice(eq + 1);
      if (value === undefined) {
        throw new Error(`sbox mcp: ${flag} needs a value`);
      }
      out.tools = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`sbox mcp: unknown flag '${arg}'`);
    } else if (out.provider === undefined) {
      out.provider = arg;
    } else {
      throw new Error(`sbox mcp: unexpected extra argument '${arg}'`);
    }
  }
  return out;
}

/** Env var names whose values look like credentials. */
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

/**
 * Values of every environment variable whose name looks like a credential
 * (`*_KEY`, `*_TOKEN`, …), so the MCP server can scrub them from tool output.
 * Values shorter than 8 characters are skipped — scrubbing those would shred
 * ordinary output.
 */
export function secretEnvValues(
  env: Record<string, string | undefined>
): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value.length >= 8 && SECRET_ENV.test(name)) {
      out.push(value);
    }
  }
  return out;
}
