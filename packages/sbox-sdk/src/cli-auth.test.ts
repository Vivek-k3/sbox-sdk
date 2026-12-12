import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_PLATFORM_URL,
  deviceLabel,
  parseAuthFlags,
  platformUrl,
  runLogin,
  runLogout,
  runWhoami,
} from "./cli-auth.js";
import {
  credentialsPath,
  readStoredApiKey,
  writeStoredApiKey,
} from "./internal/credentials.js";

const KEY = "sbox_live_abcdefghijklmnop1234";
const DEVICE_CODE = "device-code-that-must-stay-secret";

interface Step {
  body: unknown;
  headers?: Record<string, string>;
  status?: number;
}

interface Recorded {
  body?: unknown;
  url: string;
}

function scripted(steps: Step[]): {
  calls: Recorded[];
  fetch: typeof fetch;
} {
  const calls: Recorded[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ body, url });
    const step = steps.shift();
    if (!step) {
      throw new Error(`unexpected request: ${url}`);
    }
    return new Response(JSON.stringify(step.body), {
      headers: { "content-type": "application/json", ...step.headers },
      status: step.status ?? 200,
    });
  };
  return { calls, fetch: fetchImpl };
}

function capture(): {
  all: () => string;
  err: string[];
  io: { out: (m: string) => void; err: (m: string) => void };
  out: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    all: () => [...out, ...err].join("\n"),
    err,
    io: {
      err: (m: string) => err.push(m),
      out: (m: string) => out.push(m),
    },
    out,
  };
}

const tempDirs: string[] = [];

async function tempConfig(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "sbox-login-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

function codeStep(overrides: Record<string, unknown> = {}): Step {
  return {
    body: {
      device_code: DEVICE_CODE,
      expires_in: 600,
      interval: 1,
      user_code: "BCDF-GHJK",
      verification_uri: "https://platform.test/device",
      verification_uri_complete:
        "https://platform.test/device?user_code=BCDF-GHJK",
      ...overrides,
    },
  };
}

describe("sbox login", () => {
  it("polls through pending and slow_down, then saves the key", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      { body: { error: "authorization_pending" }, status: 400 },
      { body: { error: "slow_down", interval: 2 }, status: 400 },
      {
        body: {
          access_token: KEY,
          token_type: "Bearer",
          workspace: { name: "Acme" },
        },
      },
    ]);
    const sleeps: number[] = [];
    const opened: string[] = [];
    const output = capture();

    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      openUrl: (url) => {
        opened.push(url);
      },
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });

    expect(code).toBe(0);
    // slow_down adds at least 5 s to the interval, even if the body says less.
    expect(sleeps).toEqual([1000, 1000, 6000]);
    expect(opened).toEqual([
      "https://platform.test/device?user_code=BCDF-GHJK",
    ]);
    expect(server.calls.map((c) => c.url)).toEqual([
      "https://platform.sbox-sdk.dev/api/device/code",
      "https://platform.sbox-sdk.dev/api/device/token",
      "https://platform.sbox-sdk.dev/api/device/token",
      "https://platform.sbox-sdk.dev/api/device/token",
    ]);
    expect(server.calls[0]?.body).toEqual({ client_name: "builder sbox CLI" });
    expect(server.calls[1]?.body).toEqual({
      device_code: DEVICE_CODE,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    expect(output.out.join("\n")).toContain("BCDF-GHJK");
    expect(output.out.join("\n")).toContain("Acme");
    expect(output.out.join("\n")).toContain("…1234");
    expect(output.all()).not.toContain(KEY);
    expect(output.all()).not.toContain(DEVICE_CODE);
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBe(KEY);
  });

  it("does not open a browser with --no-browser", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      { body: { access_token: KEY, workspace: { name: "Acme" } } },
    ]);
    let opened = 0;
    const output = capture();

    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      noBrowser: true,
      openUrl: () => {
        opened++;
      },
      sleep: () => Promise.resolve(),
    });

    expect(code).toBe(0);
    expect(opened).toBe(0);
  });

  it("keeps going when the browser launcher is unavailable", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      { body: { access_token: KEY, workspace: { name: "Acme" } } },
    ]);
    const output = capture();

    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      openUrl: () => {
        throw new Error("no browser");
      },
      sleep: () => Promise.resolve(),
    });

    expect(code).toBe(0);
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBe(KEY);
  });

  it("stops on access_denied without saving a key", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      {
        body: {
          error: "access_denied",
          error_description: "You denied the request.",
        },
        status: 400,
      },
    ]);
    const output = capture();

    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });

    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("You denied the request.");
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBeUndefined();
  });

  it("stops on expired_token and asks for a new login", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      { body: { error: "expired_token" }, status: 400 },
    ]);
    const output = capture();

    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });

    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("Run `sbox login` again");
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBeUndefined();
  });

  it("adds 5 s on slow_down and follows a larger platform interval", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep({ interval: 5 }),
      { body: { error: "slow_down" }, status: 400 },
      { body: { error: "slow_down", interval: 20 }, status: 400 },
      { body: { access_token: KEY } },
    ]);
    const sleeps: number[] = [];
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: capture().io,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(code).toBe(0);
    expect(sleeps).toEqual([5000, 10_000, 20_000]);
  });

  it("waits Retry-After seconds on a 429", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep({ interval: 5 }),
      {
        body: { error: "slow_down" },
        headers: { "retry-after": "30" },
        status: 429,
      },
      { body: { access_token: KEY } },
    ]);
    const sleeps: number[] = [];
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: capture().io,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(code).toBe(0);
    expect(sleeps).toEqual([5000, 30_000]);
  });

  it("stops on invalid_grant without saving a key", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      {
        body: { error: "invalid_grant", error_description: "already used" },
        status: 400,
      },
    ]);
    const output = capture();
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("already used");
    await expect(
      readStoredApiKey({ env, platform: "linux" as const })
    ).resolves.toBeUndefined();
  });

  it("gives up once expires_in has passed", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep({ expires_in: 10 }),
      { body: { error: "authorization_pending" }, status: 400 },
    ]);
    let clock = 0;
    const output = capture();
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: output.io,
      now: () => clock,
      sleep: (ms) => {
        clock += ms * 6;
        return Promise.resolve();
      },
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("Run `sbox login` again");
    // The code request and one poll; the second wait crosses the deadline.
    expect(server.calls).toHaveLength(2);
  });

  it("retries a dropped poll but gives up after three in a row", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    let polls = 0;
    const flaky: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/device/code")) {
        return new Response(JSON.stringify(codeStep().body), { status: 200 });
      }
      polls += 1;
      if (polls < 3) {
        throw new Error("network down");
      }
      return new Response(JSON.stringify({ access_token: KEY }), {
        status: 200,
      });
    };
    const ok = await runLogin({
      env,
      fetch: flaky,
      hostname: () => "builder",
      io: capture().io,
      sleep: () => Promise.resolve(),
    });
    expect(ok).toBe(0);

    const dead: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/device/code")) {
        return new Response(JSON.stringify(codeStep().body), { status: 200 });
      }
      throw new Error("network down");
    };
    const output = capture();
    const failed = await runLogin({
      env: { XDG_CONFIG_HOME: await tempConfig() },
      fetch: dead,
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });
    expect(failed).toBe(1);
    expect(output.err.join("\n")).toContain("lost the connection");
  });

  it("never writes the key or device code to stdout or stderr", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep(),
      { body: { access_token: KEY, workspace: { name: "Acme" } } },
    ]);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      // No `io`: this goes through the real process streams.
      const code = await runLogin({
        env,
        fetch: server.fetch,
        hostname: () => "builder",
        noBrowser: true,
        sleep: () => Promise.resolve(),
      });
      expect(code).toBe(0);
      await runWhoami({ env, platform: "linux" as const });
      await runLogout({ env, platform: "linux" as const });
      const written = [...stdout.mock.calls, ...stderr.mock.calls]
        .map((c) => String(c[0]))
        .join("");
      expect(written).toContain("…1234");
      expect(written).not.toContain(KEY);
      expect(written).not.toContain(DEVICE_CODE);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("honours --platform-url and SBOX_PLATFORM_URL", async () => {
    expect(platformUrl("https://staging.test/", {})).toBe(
      "https://staging.test"
    );
    expect(
      platformUrl(undefined, { SBOX_PLATFORM_URL: "https://env.test" })
    ).toBe("https://env.test");
    expect(platformUrl(undefined, {})).toBe(DEFAULT_PLATFORM_URL);

    const env = {
      SBOX_PLATFORM_URL: "https://env.test",
      XDG_CONFIG_HOME: await tempConfig(),
    };
    const server = scripted([codeStep(), { body: { access_token: KEY } }]);
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: capture().io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(0);
    expect(server.calls[0]?.url).toBe("https://env.test/api/device/code");
  });
});

describe("sbox identity", () => {
  it("prints the environment key's last four characters", async () => {
    const output = capture();
    const code = await runWhoami({
      env: { SBOX_API_KEY: "sbox_live_env9876" },
      io: output.io,
    });
    expect(code).toBe(0);
    expect(output.out.join("\n")).toContain("SBOX_API_KEY (…9876)");
    expect(output.all()).not.toContain("env9876");
  });

  it("prints the stored key's path and last four characters", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    await writeStoredApiKey(KEY, {
      env,
      platform: "linux" as const,
    });
    const output = capture();
    const code = await runWhoami({
      env,
      platform: "linux" as const,
      io: output.io,
    });
    expect(code).toBe(0);
    expect(output.out.join("\n")).toContain(
      credentialsPath({
        env,
        platform: "linux" as const,
      })
    );
    expect(output.out.join("\n")).toContain("(…1234)");
    expect(output.all()).not.toContain(KEY);
  });

  it("reports when nothing is saved", async () => {
    const output = capture();
    const code = await runWhoami({
      env: { XDG_CONFIG_HOME: await tempConfig() },
      io: output.io,
    });
    expect(code).toBe(1);
    expect(output.out.join("\n")).toContain("Not signed in");
  });

  it("logout removes the key and says it stays valid until revoked", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    await writeStoredApiKey(KEY, {
      env,
      platform: "linux" as const,
    });
    const output = capture();
    const code = await runLogout({
      env,
      platform: "linux" as const,
      io: output.io,
    });
    expect(code).toBe(0);
    expect(output.out.join("\n")).toContain("stays valid until you revoke");
    await expect(
      readStoredApiKey({
        env,
        platform: "linux" as const,
      })
    ).resolves.toBeUndefined();
    expect(output.all()).not.toContain(KEY);
  });
});

describe("sbox auth flags", () => {
  it("parses the documented flags", () => {
    expect(parseAuthFlags(["--no-browser"])).toEqual({
      help: false,
      noBrowser: true,
    });
    expect(
      parseAuthFlags([
        "--platform-url",
        "https://staging.test",
        "--label",
        "ci",
      ])
    ).toEqual({
      help: false,
      label: "ci",
      noBrowser: false,
      platformUrl: "https://staging.test",
    });
    expect(parseAuthFlags(["--platform-url=https://staging.test"])).toEqual({
      help: false,
      noBrowser: false,
      platformUrl: "https://staging.test",
    });
  });

  it("rejects an unknown flag", () => {
    expect(() => parseAuthFlags(["--wat"])).toThrow("unknown option");
  });

  it("builds a 40 character label from the hostname", () => {
    expect(deviceLabel("builder")).toBe("builder sbox CLI");
    expect(deviceLabel("a".repeat(80))).toHaveLength(40);
  });
});
