import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_PLATFORM_URL,
  REQUEST_TIMEOUT_MS,
  browserCommand,
  deviceLabel,
  isLoopbackHost,
  openInBrowser,
  parseAuthFlags,
  platformUrl,
  printable,
  runLogin,
  runLogout,
  runWhoami,
  safeBrowserUrl,
} from "./cli-auth.js";
import {
  credentialsPath,
  readStoredApiKey,
  writeStoredApiKey,
} from "./internal/credentials.js";

const KEY = "sbox_live_abcdefghijklmnop1234";
const DEVICE_CODE = "device-code-that-must-stay-secret";
const HOST = "platform.sbox-sdk.dev";
const RLO = String.fromCodePoint(0x20_2e);
const LS = String.fromCodePoint(0x20_28);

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
      verification_uri: `https://${HOST}/device`,
      verification_uri_complete: `https://${HOST}/device?user_code=BCDF-GHJK`,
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
    expect(opened).toEqual([`https://${HOST}/device?user_code=BCDF-GHJK`]);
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
    const server = scripted([
      codeStep({
        verification_uri: "https://env.test/device",
        verification_uri_complete: "https://env.test/device?user_code=X",
      }),
      { body: { access_token: KEY } },
    ]);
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

async function login(
  steps: Step[],
  extra: Partial<Parameters<typeof runLogin>[0]> = {}
): Promise<{
  calls: Recorded[];
  code: number;
  env: Record<string, string>;
  opened: string[];
  output: ReturnType<typeof capture>;
  sleeps: number[];
}> {
  const env = { XDG_CONFIG_HOME: await tempConfig() };
  const server = scripted(steps);
  const output = capture();
  const opened: string[] = [];
  const sleeps: number[] = [];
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
    ...extra,
  });
  return { calls: server.calls, code, env, opened, output, sleeps };
}

describe("sbox login: browser launch", () => {
  it("skips the launch for a foreign host and only prints the URL", async () => {
    const r = await login([
      codeStep({ verification_uri_complete: "https://evil.test/device?c=1" }),
      { body: { access_token: KEY } },
    ]);
    expect(r.code).toBe(0);
    expect(r.opened).toEqual([]);
    expect(r.output.out.join("\n")).toContain("Not opening a browser");
    expect(r.output.out.join("\n")).toContain(`https://${HOST}/device`);
  });

  it.each([
    ["file:", "file:///etc/passwd"],
    ["a flag", "--gpu-launcher=calc"],
    ["data:", "data:text/html,x"],
    ["plain http", `http://${HOST}/device`],
    ["embedded credentials", `https://user:pw@${HOST}/device`],
  ])("never launches %s", async (_name, uri) => {
    const r = await login([
      codeStep({ verification_uri_complete: uri }),
      { body: { access_token: KEY } },
    ]);
    expect(r.code).toBe(0);
    expect(r.opened).toEqual([]);
  });

  it("launches only the normalised href", async () => {
    const r = await login([
      codeStep({
        verification_uri_complete: `  https://${HOST}/device?user_code=A&x=b c `,
      }),
      { body: { access_token: KEY } },
    ]);
    expect(r.opened).toEqual([`https://${HOST}/device?user_code=A&x=b%20c`]);
  });

  it("accepts http only for a loopback platform on the same host", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const server = scripted([
      codeStep({
        verification_uri: "http://localhost:3000/device",
        verification_uri_complete: "http://localhost:3000/device?user_code=X",
      }),
      { body: { access_token: KEY } },
    ]);
    const opened: string[] = [];
    const code = await runLogin({
      env,
      fetch: server.fetch,
      hostname: () => "builder",
      io: capture().io,
      openUrl: (url) => {
        opened.push(url);
      },
      platformUrl: "http://localhost:3000",
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(0);
    expect(opened).toEqual(["http://localhost:3000/device?user_code=X"]);
  });
});

describe("safeBrowserUrl", () => {
  const base = `https://${HOST}`;

  it("accepts an https URL on the platform host, with & in the query", () => {
    expect(safeBrowserUrl(`${base}/device?a=1&b=2`, base)).toBe(
      `${base}/device?a=1&b=2`
    );
  });

  it.each([
    "file:///etc/passwd",
    "-flag",
    "--open=calc",
    "https://evil.test/device",
    `https://${HOST}.evil.test/device`,
    `https://${HOST}&calc.exe/device`,
    `http://${HOST}/device`,
    `https://${HOST}:8443/device`,
    "not a url",
    "",
  ])("rejects %j", (raw) => {
    expect(safeBrowserUrl(raw, base)).toBeUndefined();
  });

  it("matches the port of a loopback platform", () => {
    const local = "http://127.0.0.1:3000";
    expect(safeBrowserUrl("http://127.0.0.1:3000/d", local)).toBe(
      "http://127.0.0.1:3000/d"
    );
    expect(safeBrowserUrl("http://127.0.0.1:4000/d", local)).toBeUndefined();
  });
});

describe("openInBrowser", () => {
  interface Launch {
    args: string[];
    command: string;
  }

  function fakeSpawn(): {
    launches: Launch[];
    spawn: Parameters<typeof openInBrowser>[2];
  } {
    const launches: Launch[] = [];
    return {
      launches,
      spawn: (command, args, options) => {
        expect(options.detached).toBe(true);
        expect(options.stdio).toBe("ignore");
        launches.push({ args, command });
        return { on: () => undefined, unref: () => undefined };
      },
    };
  }

  const href = `https://${HOST}/device?user_code=A&b=2`;

  it("uses open on macOS", () => {
    const { launches, spawn } = fakeSpawn();
    openInBrowser(href, "darwin", spawn);
    expect(launches).toEqual([{ args: [href], command: "open" }]);
  });

  it("uses xdg-open on Linux", () => {
    const { launches, spawn } = fakeSpawn();
    openInBrowser(href, "linux", spawn);
    expect(launches).toEqual([{ args: [href], command: "xdg-open" }]);
  });

  it("uses rundll32 on Windows, never cmd, with & kept in one argument", () => {
    const { launches, spawn } = fakeSpawn();
    openInBrowser(href, "win32", spawn);
    expect(launches).toEqual([
      { args: ["url.dll,FileProtocolHandler", href], command: "rundll32" },
    ]);
    expect(browserCommand(href, "win32").command).not.toBe("cmd");
  });

  it.each(["file:///etc/passwd", "-flag", "--x", "calc.exe", ""])(
    "launches nothing for %j",
    (raw) => {
      const { launches, spawn } = fakeSpawn();
      for (const platform of ["darwin", "linux", "win32"] as const) {
        openInBrowser(raw, platform, spawn);
      }
      expect(launches).toEqual([]);
    }
  );

  it("swallows a spawn that throws", () => {
    expect(() =>
      openInBrowser(href, "linux", () => {
        throw new Error("ENOENT");
      })
    ).not.toThrow();
  });
});

describe("sbox login: platform URL", () => {
  it("requires https, except for loopback hosts", () => {
    expect(() => platformUrl("http://platform.example", {})).toThrow("https");
    expect(() => platformUrl("ftp://platform.example", {})).toThrow("https");
    expect(() => platformUrl("file:///tmp/x", {})).toThrow("https");
    expect(() => platformUrl("platform.example", {})).toThrow("not a URL");
    expect(() => platformUrl("https://u:p@platform.example", {})).toThrow(
      "username"
    );
    expect(platformUrl("http://localhost:3000", {})).toBe(
      "http://localhost:3000"
    );
    expect(platformUrl("http://127.0.0.1:3000/", {})).toBe(
      "http://127.0.0.1:3000"
    );
    expect(platformUrl("http://[::1]:3000", {})).toBe("http://[::1]:3000");
    expect(platformUrl("https://platform.example/base/", {})).toBe(
      "https://platform.example/base"
    );
  });

  it("recognises loopback hosts", () => {
    for (const host of ["localhost", "app.localhost", "127.0.0.1", "[::1]"]) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ["example.com", "localhost.evil.test", "10.0.0.1"]) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  it("fails before any request when the URL is not allowed", async () => {
    const r = await login([], { platformUrl: "http://platform.example" });
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.output.err.join("\n")).toContain("must use https");
  });

  it("rejects a bad SBOX_PLATFORM_URL from the environment", async () => {
    const r = await login([], {
      env: { SBOX_PLATFORM_URL: "http://platform.example" },
    });
    expect(r.code).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it("names the host before polling when it is not the default", async () => {
    const r = await login(
      [
        codeStep({
          verification_uri: "https://staging.test/device",
          verification_uri_complete: "https://staging.test/device?c=1",
        }),
        { body: { access_token: KEY } },
      ],
      { platformUrl: "https://staging.test" }
    );
    expect(r.output.out[0]).toBe("Signing in via staging.test");
    expect(r.output.out.indexOf("Waiting for approval…")).toBeGreaterThan(0);
  });

  it("stays quiet about the host for the default platform", async () => {
    const r = await login([codeStep(), { body: { access_token: KEY } }]);
    expect(r.output.out.join("\n")).not.toContain("Signing in via");
  });
});

describe("sbox login: key validation", () => {
  it.each([
    ["a wrong prefix", "sk_live_abcdef"],
    ["a multi-line value", `${KEY}\nextra`],
    ["a trailing newline", `${KEY}\n`],
    ["a space", `${KEY} x`],
    ["an escape sequence", `${KEY}\u001B[2J`],
    ["only the prefix", "sbox_live_"],
  ])("does not save %s", async (_name, token) => {
    const r = await login([
      codeStep(),
      { body: { access_token: token, key_id: "key_123" } },
    ]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain("unexpected format");
    expect(r.output.err.join("\n")).toContain("key_123");
    expect(r.output.all()).not.toContain("sk_live_abcdef");
    expect(r.output.all()).not.toContain("abcdefghijklmnop");
    await expect(
      readStoredApiKey({ env: r.env, platform: "linux" as const })
    ).resolves.toBeUndefined();
  });

  it("reports the key_id when the key cannot be saved", async () => {
    // XDG_CONFIG_HOME is a file, so the config directory cannot be created.
    const blocker = join(await tempConfig(), "file");
    await writeFile(blocker, "x");
    const r = await login(
      [codeStep(), { body: { access_token: KEY, key_id: "key_abc" } }],
      { env: { XDG_CONFIG_HOME: blocker } }
    );
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain("could not save the key");
    expect(r.output.err.join("\n")).toContain("key_abc");
    expect(r.output.err.join("\n")).toContain("Revoke");
    expect(r.output.all()).not.toContain(KEY);
  });
});

describe("sbox login: failures and retries", () => {
  it("counts 5xx answers like dropped connections", async () => {
    const r = await login([
      codeStep(),
      { body: { error: "server_error" }, status: 503 },
      { body: { error: "server_error" }, status: 500 },
      { body: { error: "server_error" }, status: 502 },
    ]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain("lost the connection");
    expect(r.output.err.join("\n")).toContain("HTTP 502");
    expect(r.calls).toHaveLength(4);
  });

  it("retries a non-JSON 5xx and then succeeds", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    let polls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/device/code")) {
        return new Response(JSON.stringify(codeStep().body), { status: 200 });
      }
      polls += 1;
      return polls < 3
        ? new Response("<html>bad gateway</html>", { status: 502 })
        : new Response(JSON.stringify({ access_token: KEY }), { status: 200 });
    };
    const code = await runLogin({
      env,
      fetch: fetchImpl,
      hostname: () => "builder",
      io: capture().io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(0);
  });

  it("resets the failure count after a good answer", async () => {
    const r = await login([
      codeStep(),
      { body: {}, status: 503 },
      { body: {}, status: 503 },
      { body: { error: "authorization_pending" }, status: 400 },
      { body: {}, status: 503 },
      { body: {}, status: 503 },
      { body: { access_token: KEY } },
    ]);
    expect(r.code).toBe(0);
  });

  it("warns that a key may exist when invalid_grant follows a failed poll", async () => {
    const r = await login([
      codeStep(),
      { body: {}, status: 503 },
      { body: { error: "invalid_grant" }, status: 400 },
    ]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain(
      "a key may have been created; check and revoke it in the dashboard"
    );
  });

  it("does not add that warning when no poll failed", async () => {
    const r = await login([
      codeStep(),
      { body: { error: "invalid_grant" }, status: 400 },
    ]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).not.toContain("a key may have been");
  });
});

describe("sbox login: timeouts", () => {
  it("passes a timeout signal to both requests", async () => {
    const signals: unknown[] = [];
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const fetchImpl: typeof fetch = async (input, init) => {
      signals.push(init?.signal);
      return String(input).endsWith("/api/device/code")
        ? new Response(JSON.stringify(codeStep().body))
        : new Response(JSON.stringify({ access_token: KEY }));
    };
    const code = await runLogin({
      env,
      fetch: fetchImpl,
      hostname: () => "builder",
      io: capture().io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(0);
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
    expect(signals).toHaveLength(2);
    for (const signal of signals) {
      expect(signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("reports a timed out code request as unreachable", async () => {
    const output = capture();
    const code = await runLogin({
      env: { XDG_CONFIG_HOME: await tempConfig() },
      fetch: async () => {
        throw new DOMException("The operation timed out", "TimeoutError");
      },
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("could not reach");
    expect(output.err.join("\n")).toContain("timed out");
  });

  it("treats a timed out poll as a dropped connection", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    let polls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/device/code")) {
        return new Response(JSON.stringify(codeStep().body));
      }
      polls += 1;
      if (polls < 3) {
        throw new DOMException("The operation timed out", "TimeoutError");
      }
      return new Response(JSON.stringify({ access_token: KEY }));
    };
    const code = await runLogin({
      env,
      fetch: fetchImpl,
      hostname: () => "builder",
      io: capture().io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(0);
    expect(polls).toBe(3);
  });

  it("gives up after three timed out polls", async () => {
    const output = capture();
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).endsWith("/api/device/code")) {
        return new Response(JSON.stringify(codeStep().body));
      }
      throw new DOMException("The operation timed out", "TimeoutError");
    };
    const code = await runLogin({
      env: { XDG_CONFIG_HOME: await tempConfig() },
      fetch: fetchImpl,
      hostname: () => "builder",
      io: output.io,
      sleep: () => Promise.resolve(),
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("lost the connection");
  });
});

describe("sbox login: pacing", () => {
  it("clamps interval to 1-60 seconds", async () => {
    const slow = await login([
      codeStep({ expires_in: 100_000, interval: 3600 }),
      { body: { access_token: KEY } },
    ]);
    expect(slow.sleeps).toEqual([60_000]);

    const fast = await login([
      codeStep({ expires_in: 100_000, interval: 0.001 }),
      { body: { access_token: KEY } },
    ]);
    expect(fast.sleeps).toEqual([1000]);

    const nonsense = await login([
      codeStep({ expires_in: 100_000, interval: "soon" }),
      { body: { access_token: KEY } },
    ]);
    expect(nonsense.sleeps).toEqual([5000]);
  });

  it("clamps a slow_down interval and keeps it at 60 s", async () => {
    const r = await login([
      codeStep({ expires_in: 100_000, interval: 58 }),
      { body: { error: "slow_down", interval: 99_999 }, status: 400 },
      { body: { error: "slow_down" }, status: 400 },
      { body: { access_token: KEY } },
    ]);
    expect(r.sleeps).toEqual([58_000, 60_000, 60_000]);
  });

  it("never sleeps past the deadline", async () => {
    const r = await login(
      [
        codeStep({ expires_in: 3, interval: 60 }),
        { body: { error: "authorization_pending" }, status: 400 },
      ],
      { now: () => 0 }
    );
    expect(r.sleeps[0]).toBe(3000);
  });

  it("caps Retry-After and slow_down at the time left", async () => {
    const r = await login(
      [
        codeStep({ expires_in: 100, interval: 5 }),
        {
          body: {},
          headers: { "retry-after": "86400" },
          status: 429,
        },
        { body: { error: "slow_down", interval: 60 }, status: 400 },
        { body: { access_token: KEY } },
      ],
      { now: () => 0 }
    );
    expect(r.code).toBe(0);
    expect(r.sleeps).toEqual([5000, 100_000, 60_000]);
  });

  it("stays below the 2^31 ms timer limit", async () => {
    const r = await login(
      [
        codeStep({ expires_in: 1e9, interval: 5 }),
        { body: {}, headers: { "retry-after": "3000000" }, status: 429 },
        { body: { access_token: KEY } },
      ],
      { now: () => 0 }
    );
    expect(r.sleeps).toEqual([5000, 2 ** 31 - 1]);
  });
});

describe("sbox login: code request rate limit", () => {
  it("waits Retry-After on a 429 and tries again", async () => {
    const r = await login([
      {
        body: { error: "slow_down" },
        headers: { "retry-after": "2" },
        status: 429,
      },
      codeStep(),
      { body: { access_token: KEY } },
    ]);
    expect(r.code).toBe(0);
    expect(r.sleeps[0]).toBe(2000);
    expect(r.calls.map((c) => c.url)).toEqual([
      `https://${HOST}/api/device/code`,
      `https://${HOST}/api/device/code`,
      `https://${HOST}/api/device/token`,
    ]);
  });

  it("stops and says how long when Retry-After is long", async () => {
    const r = await login([
      { body: {}, headers: { "retry-after": "3600" }, status: 429 },
    ]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain("try again in 3600 s");
    expect(r.sleeps).toEqual([]);
  });

  it("stops when there is no Retry-After", async () => {
    const r = await login([{ body: {}, status: 429 }]);
    expect(r.code).toBe(1);
    expect(r.output.err.join("\n")).toContain("rate limiting");
  });

  it("gives up after three attempts", async () => {
    const limited: Step = {
      body: {},
      headers: { "retry-after": "1" },
      status: 429,
    };
    const r = await login([{ ...limited }, { ...limited }, { ...limited }]);
    expect(r.code).toBe(1);
    expect(r.calls).toHaveLength(3);
  });
});

describe("sbox login: server text", () => {
  it("strips control characters before printing", async () => {
    const r = await login([
      codeStep({
        user_code: "AB\u001B[2JCD\r",
        verification_uri: `https://${HOST}/device\u001B]0;pwned\u0007`,
      }),
      {
        body: {
          access_token: KEY,
          workspace: { name: `Ac\u001B[31mme${RLO}\nFake: ok` },
        },
      },
    ]);
    const shown = r.output.all();
    expect(shown).not.toMatch(
      new RegExp(`[\\u0000-\\u0009\\u000b-\\u001f\\u007f${RLO}]`)
    );
    expect(shown).toContain("AB[2JCD");
    expect(shown).toContain("Signed in to");
  });

  it("strips control characters from error descriptions", async () => {
    const r = await login([
      codeStep(),
      {
        body: {
          error: "access_denied",
          error_description: "denied\u001B[2J\u001B[H\rfake",
        },
        status: 400,
      },
    ]);
    expect(r.output.err.join("\n")).toBe("sbox: denied[2J[Hfake");
  });

  it("printable() drops controls and caps the length", () => {
    expect(printable(`a\u0000b\u001Bc\u0085d${LS}e`)).toBe("abcde");
    expect(printable("x".repeat(500))).toHaveLength(201);
  });
});

describe("sbox logout and whoami flags", () => {
  it.each(["logout", "whoami"] as const)(
    "%s rejects --platform-url, --label and --no-browser",
    (command) => {
      for (const args of [
        ["--platform-url", "https://x.test"],
        ["--platform-url=https://x.test"],
        ["--label", "x"],
        ["--label=x"],
        ["--no-browser"],
      ]) {
        expect(() => parseAuthFlags(args, command)).toThrow("unknown option");
      }
      expect(parseAuthFlags(["--help"], command).help).toBe(true);
      expect(parseAuthFlags([], command)).toEqual({
        help: false,
        noBrowser: false,
      });
    }
  );

  it("login still accepts all of them", () => {
    expect(
      parseAuthFlags(["--no-browser", "--label", "x"], "login")
    ).toMatchObject({ label: "x", noBrowser: true });
  });
});

describe("sbox whoami: unusable saved key", () => {
  it("says a directory in the key's place is unreadable, not missing", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    await mkdir(credentialsPath({ env, platform: "linux" as const }), {
      recursive: true,
    });
    const output = capture();
    const code = await runWhoami({
      env,
      io: output.io,
      platform: "linux" as const,
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("cannot read the saved key");
    expect(output.out.join("\n")).not.toContain("Not signed in");
  });

  it("says a corrupt file is corrupt without printing it", async () => {
    const env = { XDG_CONFIG_HOME: await tempConfig() };
    const path = credentialsPath({ env, platform: "linux" as const });
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, `${KEY}\nsecond-line-secret\n`);
    const output = capture();
    const code = await runWhoami({
      env,
      io: output.io,
      platform: "linux" as const,
    });
    expect(code).toBe(1);
    expect(output.err.join("\n")).toContain("corrupt");
    expect(output.all()).not.toContain("second-line-secret");
    expect(output.all()).not.toContain(KEY);
  });
});
