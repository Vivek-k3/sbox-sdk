import { describe, expect, it } from "vitest";

import { parseMcpArgs, secretEnvValues } from "./args.js";

describe("parseMcpArgs", () => {
  it("takes the first non-flag argument as the provider wherever it appears", () => {
    expect(parseMcpArgs(["e2b"]).provider).toBe("e2b");
    expect(parseMcpArgs(["--keep-alive", "e2b"]).provider).toBe("e2b");
    expect(parseMcpArgs(["--tools", "sbox_exec", "e2b"]).provider).toBe("e2b");
    expect(parseMcpArgs(["e2b", "--keep-alive"])).toMatchObject({
      keepAlive: true,
      provider: "e2b",
    });
  });

  it("parses --tools both ways and the boolean flags", () => {
    expect(parseMcpArgs(["--tools", "a,b"]).tools).toBe("a,b");
    expect(parseMcpArgs(["--tools=a,b"]).tools).toBe("a,b");
    expect(parseMcpArgs(["--allow-existing", "--keep-alive"])).toMatchObject({
      allowExisting: true,
      keepAlive: true,
    });
    expect(
      parseMcpArgs(["--allow-privileged", "--allow-destructive"])
    ).toMatchObject({
      allowDestructive: true,
      allowPrivileged: true,
    });
    expect(parseMcpArgs([])).toMatchObject({
      allowDestructive: false,
      allowExisting: false,
      allowPrivileged: false,
      keepAlive: false,
    });
  });

  it("errors on a second positional and on unknown flags", () => {
    expect(() => parseMcpArgs(["e2b", "daytona"])).toThrow(
      /unexpected extra argument 'daytona'/
    );
    expect(() => parseMcpArgs(["--bogus", "e2b"])).toThrow(
      /unknown flag '--bogus'/
    );
    expect(() => parseMcpArgs(["e2b", "-x"])).toThrow(/unknown flag '-x'/);
  });

  it("errors on a missing --tools value and a valued boolean flag", () => {
    expect(() => parseMcpArgs(["e2b", "--tools"])).toThrow(
      /--tools needs a value/
    );
    expect(() => parseMcpArgs(["--keep-alive=yes"])).toThrow(
      /--keep-alive does not take a value/
    );
  });
});

describe("secretEnvValues", () => {
  it("collects values of credential-looking names, case-insensitively", () => {
    const env = {
      E2B_API_KEY: "key-1234567890",
      FLY_API_TOKEN: "tok-1234567890",
      AWS_SECRET_ACCESS_KEY: "secret-1234567890",
      DB_PASSWORD: "pw-1234567890",
      MY_CREDENTIAL: "cred-1234567890",
      PATH: "/usr/bin:/bin",
      HOME: "/home/user",
      SHORT_KEY: "tiny",
    };
    expect(secretEnvValues(env)).toEqual([
      "key-1234567890",
      "tok-1234567890",
      "secret-1234567890",
      "pw-1234567890",
      "cred-1234567890",
    ]);
  });

  it("skips unset and too-short values", () => {
    expect(secretEnvValues({ EMPTY_TOKEN: "", SHORT_SECRET: "abc" })).toEqual(
      []
    );
  });
});
