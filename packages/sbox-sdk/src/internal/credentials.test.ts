import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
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
