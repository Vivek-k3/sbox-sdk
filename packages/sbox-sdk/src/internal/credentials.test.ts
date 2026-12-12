import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CredentialsError,
  credentialsDir,
  credentialsPath,
  maskKey,
  readStoredApiKey,
  removeStoredApiKey,
  resolveApiKey,
  writeStoredApiKey,
} from "./credentials.js";

const KEY = "sbox_live_abcdefghijklmnop1234";

const tempDirs: string[] = [];

async function tempConfig(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sbox-credentials-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

describe("credentials: path", () => {
  it("uses XDG_CONFIG_HOME when it is set", async () => {
    const dir = await tempConfig();
    const opts = {
      env: { XDG_CONFIG_HOME: dir },
      home: "/home/me",
      platform: "linux" as const,
    };
    expect(credentialsDir(opts)).toBe(join(dir, "sbox"));
    expect(credentialsPath(opts)).toBe(join(dir, "sbox", "credentials"));
  });

  it("falls back to ~/.config", () => {
    const opts = { env: {}, home: "/home/me", platform: "linux" as const };
    expect(credentialsDir(opts)).toBe(join("/home/me", ".config", "sbox"));
  });

  it("uses %APPDATA% on Windows", () => {
    const appData = "/Users/me/AppData/Roaming";
    const opts = {
      env: { APPDATA: appData },
      home: "/Users/me",
      platform: "win32" as const,
    };
    expect(credentialsPath(opts)).toBe(join(appData, "sbox", "credentials"));
  });
});

describe("credentials: file", () => {
  it("round-trips the key and removes it", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const path = await writeStoredApiKey(KEY, {
      env,
      platform: "linux" as const,
    });
    expect(path).toBe(
      credentialsPath({
        env,
        platform: "linux" as const,
      })
    );
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBe(KEY);
    await removeStoredApiKey({
      env,
      platform: "linux" as const,
    });
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBeUndefined();
  });

  it("treats an empty file as missing", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const path = credentialsPath({
      env,
      platform: "linux" as const,
    });
    await mkdir(
      credentialsDir({
        env,
        platform: "linux" as const,
      }),
      { recursive: true }
    );
    await writeFile(path, "\n");
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "creates the directory as 0700 and the file as 0600",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      const path = await writeStoredApiKey(KEY, {
        env,
        platform: "linux" as const,
      });
      const file = await stat(path);
      const dir = await stat(
        credentialsDir({
          env,
          platform: "linux" as const,
        })
      );
      expect(file.mode % 0o1000).toBe(0o600);
      expect(dir.mode % 0o1000).toBe(0o700);
    }
  );
});

const posixOnly = process.platform === "win32";
const posix = { platform: "linux" as const };

describe("credentials: hardened write", () => {
  it.skipIf(posixOnly)(
    "leaves no temp file behind and never reuses a name",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      await writeStoredApiKey(KEY, { env, ...posix });
      await writeStoredApiKey(KEY, { env, ...posix });
      const names = await readdir(credentialsDir({ env, ...posix }));
      expect(names).toEqual(["credentials"]);
    }
  );

  it.skipIf(posixOnly)(
    "removes the temp file when the rename fails",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      const path = credentialsPath({ env, ...posix });
      // A non-empty directory in the key's place makes rename() fail.
      await mkdir(join(path, "inner"), { recursive: true });
      await expect(writeStoredApiKey(KEY, { env, ...posix })).rejects.toThrow();
      const names = await readdir(credentialsDir({ env, ...posix }));
      expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([]);
    }
  );

  it.skipIf(posixOnly)("refuses a symlinked config directory", async () => {
    const root = await tempConfig();
    const target = join(root, "elsewhere");
    await mkdir(target);
    await symlink(target, join(root, "sbox"));
    await expect(
      writeStoredApiKey(KEY, { env: { XDG_CONFIG_HOME: root }, ...posix })
    ).rejects.toThrow("symlink");
    expect(await readdir(target)).toEqual([]);
  });

  it.skipIf(posixOnly)(
    "refuses a directory owned by someone else",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      const uid = process.getuid?.() ?? 0;
      const spy = vi
        .spyOn(process as { getuid: () => number }, "getuid")
        .mockReturnValue(uid + 1);
      try {
        await expect(writeStoredApiKey(KEY, { env, ...posix })).rejects.toThrow(
          "not owned"
        );
      } finally {
        spy.mockRestore();
      }
      expect(await readdir(credentialsDir({ env, ...posix }))).toEqual([]);
    }
  );

  it.skipIf(posixOnly)(
    "tightens group and other bits on an existing directory",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      const dir = credentialsDir({ env, ...posix });
      await mkdir(dir, { recursive: true });
      await chmod(dir, 0o775);
      await writeStoredApiKey(KEY, { env, ...posix });
      expect((await stat(dir)).mode % 0o100).toBe(0);
      expect(
        (await stat(credentialsPath({ env, ...posix }))).mode % 0o100
      ).toBe(0);
    }
  );

  it("does not apply POSIX directory checks on Windows", async () => {
    const root = await tempConfig();
    const target = join(root, "elsewhere");
    await mkdir(target);
    await symlink(target, join(root, "sbox"));
    // The injected platform skips the POSIX-only symlink check.
    await expect(
      writeStoredApiKey(KEY, {
        env: { APPDATA: root },
        platform: "win32" as const,
      })
    ).resolves.toContain("credentials");
  });
});

describe("credentials: unusable file", () => {
  it("reports a directory in the key's place as unreadable", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    await mkdir(credentialsPath({ env, ...posix }), { recursive: true });
    const error = await readStoredApiKey({ env, ...posix }).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(CredentialsError);
    expect(error).toMatchObject({ kind: "unreadable" });
    expect((error as Error).message).toContain("cannot read");
  });

  it.skipIf(posixOnly || process.getuid?.() === 0)(
    "reports EACCES instead of a missing key",
    async () => {
      const env = { XDG_CONFIG_HOME: await tempConfig() };
      const path = await writeStoredApiKey(KEY, { env, ...posix });
      await chmod(path, 0o000);
      const error = await readStoredApiKey({ env, ...posix }).catch(
        (e: unknown) => e
      );
      expect(error).toMatchObject({ kind: "unreadable" });
      expect((error as Error).message).toContain("EACCES");
      expect((error as Error).message).not.toContain(KEY);
    }
  );

  it("reports a file with more than one token as corrupt", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const path = credentialsPath({ env, ...posix });
    await mkdir(credentialsDir({ env, ...posix }), { recursive: true });
    await writeFile(path, `${KEY}\nanother-secret\n`);
    const error = await readStoredApiKey({ env, ...posix }).catch(
      (e: unknown) => e
    );
    expect(error).toMatchObject({ kind: "corrupt" });
    expect((error as Error).message).not.toContain("another-secret");
    await expect(resolveApiKey({ env, ...posix })).rejects.toBeInstanceOf(
      CredentialsError
    );
  });
});

describe("credentials: resolution", () => {
  it("prefers SBOX_API_KEY over the stored key", async () => {
    const env = {
      SBOX_API_KEY: "sbox_live_env9999",
      XDG_CONFIG_HOME: await tempConfig(),
    };
    await writeStoredApiKey(KEY, {
      env,
      platform: "linux" as const,
    });
    await expect(
      resolveApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toEqual({
      apiKey: "sbox_live_env9999",
      source: "env",
    });
  });

  it("uses the stored key when SBOX_API_KEY is missing or empty", async () => {
    const env = { SBOX_API_KEY: "", XDG_CONFIG_HOME: await tempConfig() };
    await writeStoredApiKey(KEY, {
      env,
      platform: "linux" as const,
    });
    await expect(
      resolveApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toEqual({
      apiKey: KEY,
      source: "stored",
    });
  });

  it("reports none when neither key exists", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    await expect(
      resolveApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toEqual({ source: "none" });
  });
});

describe("credentials: test isolation", () => {
  it("points the default config directory at a temp dir, not the real home", () => {
    // test-setup.ts sets XDG_CONFIG_HOME so no test can touch a real login.
    expect(credentialsPath().startsWith(tmpdir())).toBe(true);
    expect(process.env.SBOX_API_KEY).toBeUndefined();
  });
});

describe("credentials: mask", () => {
  it("prints only the last four characters", () => {
    expect(maskKey(KEY)).toBe("…1234");
    expect(maskKey(KEY)).not.toContain("abcdef");
    expect(maskKey("abc")).toBe("…");
  });
});
