import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// The official MCP registry reads `server.json` and checks that the published
// npm package's `mcpName` equals the server name. These checks catch the two
// ways that listing breaks silently: a renamed server and a stale pointer.
const read = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf-8"));

describe("server.json", () => {
  const server = read("server.json");
  const pkg = read("package.json");

  it("names the same server as package.json mcpName", () => {
    expect(pkg.mcpName).toBe(server.name);
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  });

  it("stays within the registry's description limit", () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it("points the npm package at this package's mcp stdio command", () => {
    const [npm] = server.packages;
    expect(npm.registryType).toBe("npm");
    expect(npm.registryBaseUrl).toBe("https://registry.npmjs.org");
    expect(npm.identifier).toBe(pkg.name);
    expect(npm.transport.type).toBe("stdio");
    expect(npm.packageArguments[0]).toMatchObject({
      type: "positional",
      value: "mcp",
    });
    expect(npm.version).toBe(server.version);
    expect(pkg.bin.sbox).toBeDefined();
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

  it("documents only environment variables the CLI reads", () => {
    const cli = readFileSync(new URL("../cli.ts", import.meta.url), "utf-8");
    const args = readFileSync(new URL("args.ts", import.meta.url), "utf-8");
    for (const v of server.packages[0].environmentVariables) {
      expect(cli + args, v.name).toContain(v.name);
    }
  });
});
