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
      "127.0.0.1",
      "127.255.0.9",
      "[::1]",
      "::1",
    ]) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it("rejects everything else", () => {
    for (const h of [
      "example.com",
      "10.0.0.1",
      "126.0.0.1",
      "[::2]",
      "0.0.0.0",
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
  const ENV_KEYS = ["MARITIME_API_URL", "BOXD_BASE_URL"] as const;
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
    saveEnv("MARITIME_API_URL");
    saveEnv("BOXD_BASE_URL");
    process.env.MARITIME_API_URL = "http://attacker.test";
    process.env.BOXD_BASE_URL = "http://attacker.test";
    const { maritime } = await import("../maritime/index.js");
    const { boxd } = await import("../boxd/index.js");
    expect(() => maritime({ apiKey: "k" })).toThrow(SandboxError);
    expect(() => boxd({ apiKey: "k" })).toThrow(SandboxError);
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
