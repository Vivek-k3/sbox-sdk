/**
 * Load a real provider adapter by id ("e2b", "daytona", "vercel", ...) from
 * its `sbox-sdk/<id>` subpath and call its factory with an empty options object, so
 * it reads its credentials from the environment (E2B_API_KEY, DAYTONA_API_KEY,
 * ...). Install the provider's own SDK first, for example
 * `pnpm add @e2b/code-interpreter`.
 */
import type { SandboxProvider } from "sbox-sdk";

const camel = (id: string): string =>
  id.replaceAll(/-([a-z])/gu, (_, c: string) => c.toUpperCase());

export const loadProvider = async (id: string): Promise<SandboxProvider> => {
  const mod = (await import(`sbox-sdk/${id}`)) as Record<string, unknown>;
  const factory = mod[camel(id)];
  if (typeof factory !== "function") {
    throw new TypeError(`sbox-sdk/${id} has no ${camel(id)}() factory`);
  }
  return (factory as (opts: object) => SandboxProvider)({});
};
