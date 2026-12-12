import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// The official MCP registry reads `server.json`. Only the hosted remote is
// listed for now. These checks catch the ways that listing breaks silently: a
// malformed server name, an over-long description, a changed endpoint.
const read = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8"));

describe("server.json", () => {
  const server = read("server.json");

  it("uses the 2025-12-11 registry schema and a valid server name", () => {
    expect(server.$schema).toBe(
      "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
    );
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  });

  it("stays within the registry's description limit", () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it("lists only the hosted remote until sbox mcp runs from a plain npx", () => {
    expect(server.packages).toBeUndefined();
    expect(server.remotes).toHaveLength(1);
  });

  it("lists the hosted endpoint as streamable HTTP with Bearer auth", () => {
    const [remote] = server.remotes;
    expect(remote.type).toBe("streamable-http");
    expect(remote.url).toBe("https://api.sbox-sdk.dev/mcp");
    const auth = remote.headers.find(
      (h: { name: string }) => h.name === "Authorization"
    );
    expect(auth).toMatchObject({ isRequired: true, isSecret: true });
    expect(auth.value).toMatch(/^Bearer \{\w+\}$/);
  });
});
