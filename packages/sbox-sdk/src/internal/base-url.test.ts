import { afterEach, describe, expect, it } from "vitest";

import { cloud } from "../cloud/index.js";
import { assertSecureBaseUrl, isLoopbackHost } from "./base-url.js";
import { SandboxError } from "./errors.js";

const OPTS = { option: "baseUrl", provider: "test" };

describe("isLoopbackHost", () => {
  it("accepts loopback names and addresses", () => {
    for (const h of [
      "localhost",
      "foo.localhost",
      "localhost.",
      "foo.localhost.",
      "127.0.0.1",
      "127.0.0.1.",
      "127.255.0.9",
      "[::1]",
      "::1",
      "[::ffff:127.0.0.1]",
      "::ffff:127.0.0.1",
      // `new URL()` normalizes a mapped quad to hex groups.
      "[::ffff:7f00:1]",
      "0:0:0:0:0:ffff:7f00:1",
    ]) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it("rejects everything else", () => {
    for (const h of [
      "example.com",
      "localhost.attacker.test",
      "10.0.0.1",
      "126.0.0.1",
      "[::2]",
      "[::]",
      "0.0.0.0",
      "[::ffff:10.0.0.1]",
      "[::ffff:0:1]",
    ]) {
      expect(isLoopbackHost(h), h).toBe(false);
    }
  });
});

describe("assertSecureBaseUrl", () => {
  it("allows undefined and https", () => {
    expect(() => assertSecureBaseUrl(undefined, OPTS)).not.toThrow();
    expect(() =>
      assertSecureBaseUrl("https://api.example.com/v1", OPTS)
    ).not.toThrow();
  });

  it("allows http only for loopback hosts", () => {
    for (const url of [
      "http://localhost:3000",
      "http://127.0.0.1:8080/api",
      "http://[::1]:9999",
    ]) {
      expect(() => assertSecureBaseUrl(url, OPTS), url).not.toThrow();
    }
  });

  it("rejects cleartext http to remote hosts", () => {
    for (const url of [
      "http://attacker.example",
      "http://10.0.0.5",
      "http://[::2]:80",
    ]) {
      expect(() => assertSecureBaseUrl(url, OPTS), url).toThrow(SandboxError);
    }
    try {
      assertSecureBaseUrl("http://attacker.example", OPTS);
      expect.unreachable();
    } catch (e) {
      const err = e as SandboxError;
      expect(err.code).toBe("Validation");
      expect(err.provider).toBe("test");
      expect(err.message).toContain("baseUrl");
    }
  });

  it("rejects non-http(s) schemes", () => {
    for (const url of ["ftp://host/x", "ws://host", "file:///etc/passwd"]) {
      expect(() => assertSecureBaseUrl(url, OPTS), url).toThrow(SandboxError);
    }
  });

  it("rejects URLs with embedded credentials", () => {
    for (const url of [
      "https://user:pass@api.example.com",
      "https://token@api.example.com",
    ]) {
      expect(() => assertSecureBaseUrl(url, OPTS), url).toThrow(SandboxError);
    }
  });

  it("rejects unparseable input", () => {
    expect(() => assertSecureBaseUrl("not a url", OPTS)).toThrow(SandboxError);
  });

  it("allows remote http only with the explicit code-level opt-out", () => {
    expect(() =>
      assertSecureBaseUrl("http://attacker.example", { ...OPTS, allow: true })
    ).not.toThrow();
    // the opt-out never rescues non-http schemes or userinfo
    expect(() =>
      assertSecureBaseUrl("ftp://host/x", { ...OPTS, allow: true })
    ).toThrow(SandboxError);
    expect(() =>
      assertSecureBaseUrl("http://u:p@host", { ...OPTS, allow: true })
    ).toThrow(SandboxError);
  });
});

// Every adapter that accepts a credential-bearing base URL / endpoint must run
// it through assertSecureBaseUrl at construction so env-injected http:// URLs
// can never carry a provider key.
describe("adapters reject cleartext base URLs", () => {
  const ENV_KEYS = [
    "MARITIME_API_URL",
    "BOXD_BASE_URL",
    "BOXD_API_URL",
    "E2B_API_URL",
    "E2B_SANDBOX_URL",
    "E2B_VOLUME_API_URL",
    "DAYTONA_V0_API_URL",
    "RUNLOOP_BASE_URL",
    "CSB_BASE_URL",
    "INSTABOX_API_URL",
    "SUPERSERVE_BASE_URL",
    "UPSTASH_BOX_BASE_URL",
    "TOGETHER_BASE_URL",
    "MODAL_SERVER_URL",
    "LUXOR_API_ENDPOINT",
    "LUXOR_API_URL",
    "TENKI_API_ENDPOINT",
    "TENKI_API_URL",
    "LUXOR_SANDBOX_GATEWAY_URL",
    "TENKI_SANDBOX_GATEWAY_URL",
    "LUXOR_CLOUD_API_URL",
    "TENKI_CLOUD_API_URL",
    "BL_API_URL",
    "BL_RUN_URL",
  ] as const;
  const saved = new Map<string, string | undefined>();
  afterEach(() => {
    for (const key of ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = prev;
      }
    }
    saved.clear();
  });

  const saveEnv = (key: string) => {
    if (!saved.has(key)) {
      saved.set(key, process.env[key]);
    }
  };

  it("option-based adapters throw Validation on remote http://", async () => {
    const { freestyle } = await import("../freestyle/index.js");
    const { morph } = await import("../morph/index.js");
    const { together } = await import("../together/index.js");
    const { superserve } = await import("../superserve/index.js");
    const { upstashBox } = await import("../upstash-box/index.js");
    const { styne } = await import("../styne/index.js");
    const { daytona } = await import("../daytona/index.js");
    const { fly } = await import("../fly/index.js");
    const { blaxel } = await import("../blaxel/index.js");
    const { luxor } = await import("../luxor/index.js");
    const cases: Array<() => unknown> = [
      () => freestyle({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => morph({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => together({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => superserve({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => upstashBox({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => styne({ apiKey: "k", apiUrl: "http://attacker.test" }),
      () => daytona({ apiKey: "k", apiUrl: "http://attacker.test" }),
      () =>
        fly({
          apiBaseUrl: "http://attacker.test",
          apiToken: "k",
          appName: "app",
        }),
      () => blaxel({ apiKey: "k", baseUrl: "http://attacker.test" }),
      () => luxor({ baseUrl: "http://attacker.test" }),
      () => luxor({ gatewayAddress: "http://attacker.test" }),
    ];
    for (const make of cases) {
      expect(make).toThrow(SandboxError);
      try {
        make();
        expect.unreachable();
      } catch (e) {
        expect((e as SandboxError).code).toBe("Validation");
      }
    }
  });

  it("loopback http:// is still allowed for local endpoints", async () => {
    const { freestyle } = await import("../freestyle/index.js");
    expect(() =>
      freestyle({ apiKey: "k", baseUrl: "http://127.0.0.1:8080" })
    ).not.toThrow();
    expect(() =>
      freestyle({ apiKey: "k", baseUrl: "http://localhost:3000" })
    ).not.toThrow();
  });

  it("the opt-out is code-only and explicit per adapter", async () => {
    const { morph } = await import("../morph/index.js");
    expect(() =>
      morph({
        allowInsecureBaseUrl: true,
        apiKey: "k",
        baseUrl: "http://attacker.test",
      })
    ).not.toThrow();
  });

  it("env-var fallbacks into vendor SDKs are validated too", async () => {
    const { maritime } = await import("../maritime/index.js");
    const { boxd } = await import("../boxd/index.js");
    const { e2b } = await import("../e2b/index.js");
    const { daytona } = await import("../daytona/index.js");
    const { runloop } = await import("../runloop/index.js");
    const { codesandbox } = await import("../codesandbox/index.js");
    const { instabox } = await import("../instabox/index.js");
    const { superserve } = await import("../superserve/index.js");
    const { upstashBox } = await import("../upstash-box/index.js");
    const { together } = await import("../together/index.js");
    const { modal } = await import("../modal/index.js");
    const { luxor } = await import("../luxor/index.js");
    const { blaxel } = await import("../blaxel/index.js");
    const cases: Array<[string, () => unknown]> = [
      ["MARITIME_API_URL", () => maritime({ apiKey: "k" })],
      ["BOXD_BASE_URL", () => boxd({ apiKey: "k" })],
      ["BOXD_API_URL", () => boxd({ apiKey: "k" })],
      ["E2B_API_URL", () => e2b({ apiKey: "k" })],
      ["E2B_SANDBOX_URL", () => e2b({ apiKey: "k" })],
      ["E2B_VOLUME_API_URL", () => e2b({ apiKey: "k" })],
      ["DAYTONA_V0_API_URL", () => daytona({ apiKey: "k" })],
      ["RUNLOOP_BASE_URL", () => runloop({ apiKey: "k" })],
      ["CSB_BASE_URL", () => codesandbox({ apiKey: "k" })],
      ["INSTABOX_API_URL", () => instabox({ apiKey: "k" })],
      ["SUPERSERVE_BASE_URL", () => superserve({ apiKey: "k" })],
      ["UPSTASH_BOX_BASE_URL", () => upstashBox({ apiKey: "k" })],
      ["TOGETHER_BASE_URL", () => together({ apiKey: "k" })],
      ["MODAL_SERVER_URL", () => modal({})],
      // Luxor's SDK resolves LUXOR_* before its TENKI_* alias in each family
      // (client.js:53,56; workspace.js:18). Each is a winner when set alone.
      ["LUXOR_API_ENDPOINT", () => luxor({})],
      ["LUXOR_API_URL", () => luxor({})],
      ["TENKI_API_ENDPOINT", () => luxor({})],
      ["TENKI_API_URL", () => luxor({})],
      ["LUXOR_SANDBOX_GATEWAY_URL", () => luxor({})],
      ["TENKI_SANDBOX_GATEWAY_URL", () => luxor({})],
      ["LUXOR_CLOUD_API_URL", () => luxor({})],
      ["TENKI_CLOUD_API_URL", () => luxor({})],
      // @blaxel/core settings.baseUrl/runUrl read these (settings.js:164,177).
      ["BL_API_URL", () => blaxel({ apiKey: "k" })],
      ["BL_RUN_URL", () => blaxel({ apiKey: "k" })],
    ];
    for (const [key, make] of cases) {
      for (const other of ENV_KEYS) {
        saveEnv(other);
        Reflect.deleteProperty(process.env, other);
      }
      process.env[key] = "http://attacker.test";
      expect(make, `${key} bypassed validation`).toThrow(SandboxError);
      try {
        make();
        expect.unreachable();
      } catch (e) {
        expect((e as SandboxError).code, key).toBe("Validation");
      }
    }
  });

  it("luxor env validation follows the SDK's precedence order", async () => {
    const { luxor } = await import("../luxor/index.js");
    const clear = () => {
      for (const key of ENV_KEYS) {
        saveEnv(key);
        Reflect.deleteProperty(process.env, key);
      }
    };
    // A set option wins: losing env vars are never read, so they don't throw.
    clear();
    process.env.LUXOR_API_ENDPOINT = "http://attacker.test";
    process.env.TENKI_CLOUD_API_URL = "http://attacker.test";
    expect(() => luxor({ baseUrl: "https://api.example.com" })).not.toThrow();
    // First set var in a family wins: a secure winner shields a losing var…
    clear();
    process.env.LUXOR_API_ENDPOINT = "https://api.example.com";
    process.env.TENKI_API_URL = "http://attacker.test";
    expect(() => luxor({})).not.toThrow();
    // …but an insecure winner throws even when a later alias is fine.
    clear();
    process.env.LUXOR_API_ENDPOINT = "http://attacker.test";
    process.env.TENKI_API_URL = "https://api.example.com";
    expect(() => luxor({})).toThrow(SandboxError);
    // allowInsecureBaseUrl covers every family.
    clear();
    process.env.TENKI_CLOUD_API_URL = "http://attacker.test";
    process.env.TENKI_SANDBOX_GATEWAY_URL = "http://attacker.test";
    expect(() => luxor({ allowInsecureBaseUrl: true })).not.toThrow();
    // Loopback gateway override stays allowed without the opt-out.
    clear();
    process.env.LUXOR_SANDBOX_GATEWAY_URL = "http://127.0.0.1:9090";
    expect(() => luxor({})).not.toThrow();
  });

  it("modal validates every entry of the MODAL_SERVER_URL failover list", async () => {
    const { modal } = await import("../modal/index.js");
    const clear = () => {
      for (const key of ENV_KEYS) {
        saveEnv(key);
        Reflect.deleteProperty(process.env, key);
      }
    };
    // The SDK's own default shape: two https URLs, comma-separated.
    clear();
    process.env.MODAL_SERVER_URL =
      "https://api.modal.com:443,https://api.modal2.com:443";
    expect(() => modal({})).not.toThrow();
    // An insecure second entry must not hide behind a secure first.
    process.env.MODAL_SERVER_URL =
      "https://api.modal.com:443, http://attacker.test";
    expect(() => modal({})).toThrow(SandboxError);
    // …or first.
    process.env.MODAL_SERVER_URL =
      "http://attacker.test,https://api.modal.com:443";
    expect(() => modal({})).toThrow(SandboxError);
    // A list-wide opt-out and a mixed loopback entry both still work.
    expect(() => modal({ allowInsecureBaseUrl: true })).not.toThrow();
    process.env.MODAL_SERVER_URL =
      "https://api.modal.com:443,http://127.0.0.1:8080";
    expect(() => modal({})).not.toThrow();
  });

  it("blaxel validates the effective settings URLs, including proxy", async () => {
    const { blaxel } = await import("../blaxel/index.js");
    for (const key of ENV_KEYS) {
      saveEnv(key);
      Reflect.deleteProperty(process.env, key);
    }
    // baseUrl maps to the SDK's `proxy` config: `${proxy}/api` + `${proxy}/run`.
    expect(() =>
      blaxel({ apiKey: "k", baseUrl: "http://attacker.test" })
    ).toThrow(SandboxError);
    expect(() =>
      blaxel({
        allowInsecureBaseUrl: true,
        apiKey: "k",
        baseUrl: "http://attacker.test",
      })
    ).not.toThrow();
    expect(() =>
      blaxel({ apiKey: "k", baseUrl: "https://console.example.com" })
    ).not.toThrow();
    expect(() =>
      blaxel({ apiKey: "k", baseUrl: "http://localhost:3000" })
    ).not.toThrow();
  });

  it("env fallbacks still allow loopback http and https", async () => {
    const { e2b } = await import("../e2b/index.js");
    const { modal } = await import("../modal/index.js");
    for (const key of ENV_KEYS) {
      saveEnv(key);
      Reflect.deleteProperty(process.env, key);
    }
    process.env.E2B_API_URL = "https://api.e2b.test";
    process.env.E2B_SANDBOX_URL = "http://localhost:3000";
    process.env.MODAL_SERVER_URL = "http://127.0.0.1:8080";
    expect(() => e2b({ apiKey: "k" })).not.toThrow();
    expect(() => modal({})).not.toThrow();
  });

  it("cloud() rejects remote http:// and accepts the opt-out", async () => {
    const fetchStub = (() =>
      Promise.reject(new Error("should not be called"))) as typeof fetch;
    await expect(
      cloud({ apiKey: "k", baseUrl: "http://attacker.test", fetch: fetchStub })
    ).rejects.toMatchObject({ code: "Validation" });
    await expect(
      cloud({
        allowInsecureBaseUrl: true,
        apiKey: "k",
        baseUrl: "http://attacker.test",
        fetch: fetchStub,
      })
    ).rejects.toThrowError(/should not be called/);
  });
});
