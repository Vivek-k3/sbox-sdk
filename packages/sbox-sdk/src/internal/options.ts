import { SandboxError } from "./errors.js";

/**
 * Throw a SandboxError (never a TypeError) when a factory was called without
 * options it cannot run without. `required` maps each option name to the
 * environment variable users usually source it from, so the message tells
 * them exactly what to pass.
 */
export function requireOptions(
  provider: string,
  opts: object | undefined,
  required: Record<string, string>,
  code: "Unauthorized" | "Validation" = "Unauthorized"
): void {
  const given = (opts ?? {}) as Record<string, unknown>;
  const missing = Object.keys(required).filter((name) => !given[name]);
  if (missing.length === 0) {
    return;
  }
  const names = missing.join(", ");
  const envs = missing.map((name) => required[name]).join(", ");
  throw new SandboxError(
    code,
    `${provider}() is missing required option${missing.length > 1 ? "s" : ""}: ${names}. Pass ${
      missing.length > 1 ? "them" : "it"
    } to ${provider}({ ... }) (usually from ${envs}).`,
    { provider }
  );
}
