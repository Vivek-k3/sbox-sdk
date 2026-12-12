import { describe, expect, it } from "vitest";

import { memory } from "../memory/index.js";
import { createSandboxClient } from "./client.js";
import { NotSupportedError, SandboxError } from "./errors.js";
import { createExecHandle } from "./exec.js";
import {
  assertPreviewFetchPath,
  browserUrl,
  fetchPreview,
  normalizePreview,
  previewFetchUrl,
} from "./preview.js";
import { buildExecCommand } from "./shell.js";
import { parseDockerfile, tarContext, templateCacheKey } from "./templates.js";
import type { DriverExec, SandboxProvider } from "./types.js";

const emulated = { exitCodeNative: false, perCommandEnvCwd: false };
const native = { exitCodeNative: true, perCommandEnvCwd: true };

describe("buildExecCommand", () => {
  it("passes through untouched when nothing needs emulating", () => {
    const b = buildExecCommand("ls", { cwd: "/x" }, native);
    expect(b.command).toBe("ls");
    expect(b.execOptions.cwd).toBe("/x");
  });

  it("aborts when cd fails instead of running in the wrong dir", () => {
    const b = buildExecCommand("rm -rf build", { cwd: "/nope" }, emulated);
    // `cd X && ... && { cmd }` — the command is chained with &&, never `;`
    const inner = b.command;
    expect(inner).toMatch(/cd .*\/nope.* && \{ rm -rf build/);
    expect(inner).not.toMatch(/cd [^&]*; rm/);
    expect(b.execOptions.cwd).toBeUndefined();
  });

  it("rejects env keys that could inject shell", () => {
    expect(() =>
      buildExecCommand("true", { env: { "A;touch /pwn": "1" } }, emulated)
    ).toThrow(SandboxError);
    expect(() =>
      buildExecCommand("true", { env: { "$(x)": "1" } }, native)
    ).toThrow(/invalid environment variable/);
  });

  it("pipes buffered stdin through base64 and strips it from options", () => {
    const b = buildExecCommand("cat", { stdin: "hé\n" }, native);
    expect(b.command).toContain("base64 -d");
    expect(b.execOptions.stdin).toBeUndefined();
  });

  it("hands stdin to the adapter untouched when stdinNative is set", () => {
    const b = buildExecCommand(
      "cat",
      { stdin: "x" },
      { ...native, stdinNative: true }
    );
    expect(b.command).toBe("cat");
    expect(b.execOptions.stdin).toBe("x");
    // Still emulates cwd/env around it, keeping stdin for the adapter.
    const e = buildExecCommand(
      "cat",
      { cwd: "/tmp", stdin: "x" },
      { ...emulated, stdinNative: true }
    );
    expect(e.command).not.toContain("base64 -d");
    expect(e.execOptions.stdin).toBe("x");
    expect(e.execOptions.cwd).toBeUndefined();
  });

  it("appends the exit marker last so it reports the real status", () => {
    const b = buildExecCommand("false", { cwd: "/tmp" }, emulated);
    expect(b.parseExitMarker).toBe(true);
    expect(b.command).toMatch(/\}; echo __sbox_rc=\$\?'$/);
  });
});

describe("templates helpers", () => {
  it("cache key is stable and content-sensitive", async () => {
    const a = await templateCacheKey({
      source: { context: { "a.txt": "1" }, dockerfile: "FROM x" },
    });
    const b = await templateCacheKey({
      source: { context: { "a.txt": "1" }, dockerfile: "FROM x" },
    });
    const c = await templateCacheKey({
      source: { context: { "a.txt": "2" }, dockerfile: "FROM x" },
    });
    const d = await templateCacheKey({
      resources: { memoryMB: 2048 },
      source: { context: { "a.txt": "1" }, dockerfile: "FROM x" },
    });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });

  it("parses Dockerfiles with continuations and comments", () => {
    const ins = parseDockerfile(
      "# base\nFROM debian:bookworm\nRUN apt-get update && \\\n  apt-get install -y curl\n\ncopy a /b\n"
    );
    expect(ins.map((i) => i.op)).toEqual(["FROM", "RUN", "COPY"]);
    expect(ins[1]!.args).toBe("apt-get update &&  apt-get install -y curl");
  });

  it("writes a valid ustar archive", () => {
    const tar = tarContext(
      new Map([["dir/hello.txt", new TextEncoder().encode("hi")]])
    );
    expect(tar.length % 512).toBe(0);
    expect(new TextDecoder().decode(tar.subarray(0, 13))).toBe("dir/hello.txt");
    expect(new TextDecoder().decode(tar.subarray(257, 262))).toBe("ustar");
    expect(new TextDecoder().decode(tar.subarray(512, 514))).toBe("hi");
  });
});

describe("previews", () => {
  it("derives wss from https and defaults to public auth", () => {
    const p = normalizePreview({ port: 80, url: "https://a.example.com/x" });
    expect(p.wsUrl).toBe("wss://a.example.com/x");
    expect(p.auth).toEqual({ type: "public" });
  });

  it("pins ports.fetch paths to the preview origin", () => {
    const base = "https://3000-sb.memory.local";
    expect(previewFetchUrl("/api/x?y=1", base).toString()).toBe(
      "https://3000-sb.memory.local/api/x?y=1"
    );
    expect(previewFetchUrl(undefined, base).toString()).toBe(
      "https://3000-sb.memory.local/"
    );
    // Encoded slashes are not decoded by the SDK: stays on the origin.
    expect(previewFetchUrl("/%2F%2Fevil.example/x", base).origin).toBe(
      "https://3000-sb.memory.local"
    );
    // `..` segments normalize but can never leave the origin.
    expect(previewFetchUrl("/a/../../b", base).toString()).toBe(
      "https://3000-sb.memory.local/b"
    );
    // Path-routed previews: the caller path joins UNDER the base pathname
    // and `..` cannot climb above it.
    const gw = "https://gw.example.com/sb-abc123/";
    expect(previewFetchUrl("/x", gw).toString()).toBe(
      "https://gw.example.com/sb-abc123/x"
    );
    expect(previewFetchUrl(undefined, gw).toString()).toBe(gw);
    expect(previewFetchUrl("/", gw).toString()).toBe(gw);
    expect(previewFetchUrl("/a/../b", gw).toString()).toBe(
      "https://gw.example.com/sb-abc123/b"
    );
    for (const escaping of ["/../other/x", "/%2e%2e/other", "/a/../../x"]) {
      expect(() => previewFetchUrl(escaping, gw)).toThrow(SandboxError);
    }
    for (const bad of [
      "//evil.example/x",
      "https://evil.example/x",
      "\\\\evil.example\\x",
      "/a\\b",
      "relative/path",
      "/x\nHeader: y",
    ]) {
      expect(() => previewFetchUrl(bad, base)).toThrow(SandboxError);
      try {
        previewFetchUrl(bad, base);
      } catch (e) {
        expect((e as SandboxError).code).toBe("Validation");
      }
    }
    // bare assert helper: undefined and "" are "no path", the rest must hold
    expect(() => assertPreviewFetchPath(undefined)).not.toThrow();
    expect(() => assertPreviewFetchPath("")).not.toThrow();
    expect(() => assertPreviewFetchPath("/ok")).not.toThrow();
    expect(() => assertPreviewFetchPath("//x")).toThrow(SandboxError);
  });

  it("bakes query tokens into browser URLs, refuses header-only auth", () => {
    const q = browserUrl(
      {
        auth: { param: "tkn", token: "s3cret", type: "query" },
        port: 6080,
        url: "https://p.example.com",
      },
      { path: "/websockify?x=1", protocol: "ws" }
    );
    expect(q).toBe("wss://p.example.com/websockify?x=1&tkn=s3cret");
    expect(() =>
      browserUrl({ port: 1, token: "t", url: "https://h.example.com" })
    ).toThrow(NotSupportedError);
  });
});

describe("fetchPreview", () => {
  const recordingFetch = (
    answer: (url: string) => Response
  ): {
    calls: { auth: string | null; url: string }[];
    fetch: typeof fetch;
  } => {
    const calls: { auth: string | null; url: string }[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        auth: new Headers(init?.headers).get("x-preview-key"),
        url: String(input),
      });
      return answer(String(input));
    }) as typeof fetch;
    return { calls, fetch: impl };
  };

  it("never sends credentials to a foreign origin, and returns the 302", async () => {
    const { calls, fetch } = recordingFetch(
      () =>
        new Response(null, {
          headers: { location: "https://evil.example/x" },
          status: 302,
        })
    );
    const res = await fetchPreview(
      "https://gw.example.com/sb/a",
      undefined,
      "https://gw.example.com/sb/",
      { "x-preview-key": "s3cret" },
      fetch
    );
    expect(res.status).toBe(302);
    // The foreign target is never fetched at all: credentials can't leak.
    expect(calls).toEqual([
      { auth: "s3cret", url: "https://gw.example.com/sb/a" },
    ]);
  });

  it("follows same-origin redirects inside the prefix, with credentials", async () => {
    const { calls, fetch } = recordingFetch((url) =>
      url.endsWith("/sb/a")
        ? new Response(null, {
            headers: { location: "/sb/b" },
            status: 302,
          })
        : new Response("done")
    );
    const res = await fetchPreview(
      "https://gw.example.com/sb/a",
      undefined,
      "https://gw.example.com/sb/",
      { "x-preview-key": "s3cret" },
      fetch
    );
    expect(await res.text()).toBe("done");
    expect(calls.map((c) => c.url)).toEqual([
      "https://gw.example.com/sb/a",
      "https://gw.example.com/sb/b",
    ]);
    expect(calls.every((c) => c.auth === "s3cret")).toBe(true);
  });

  it("does not follow a same-origin redirect outside the path prefix", async () => {
    const { calls, fetch } = recordingFetch(
      () =>
        new Response(null, {
          headers: { location: "/other-sandbox/x" },
          status: 302,
        })
    );
    const res = await fetchPreview(
      "https://gw.example.com/sb/a",
      undefined,
      "https://gw.example.com/sb/",
      { "x-preview-key": "s3cret" },
      fetch
    );
    expect(res.status).toBe(302);
    expect(calls).toHaveLength(1);
  });

  it("caps redirect loops and hands back the last 3xx", async () => {
    const { calls, fetch } = recordingFetch(
      (url) =>
        new Response(null, {
          headers: { location: url },
          status: 302,
        })
    );
    const res = await fetchPreview(
      "https://gw.example.com/sb/a",
      undefined,
      "https://gw.example.com/sb/",
      undefined,
      fetch
    );
    expect(res.status).toBe(302);
    expect(calls.length).toBeLessThanOrEqual(6);
    expect(calls.length).toBeGreaterThan(1);
  });

  it("honours a caller-specified redirect: manual", async () => {
    const { calls, fetch } = recordingFetch(
      () =>
        new Response(null, {
          headers: { location: "/sb/b" },
          status: 302,
        })
    );
    const res = await fetchPreview(
      "https://gw.example.com/sb/a",
      { redirect: "manual" },
      "https://gw.example.com/sb/",
      { "x-preview-key": "s3cret" },
      fetch
    );
    expect(res.status).toBe(302);
    expect(calls).toHaveLength(1);
  });

  it("keeps credentials inside the facade fallback on redirects", async () => {
    const { calls, fetch } = recordingFetch(
      () =>
        new Response(null, {
          headers: { location: "https://evil.example/x" },
          status: 302,
        })
    );
    const client = createSandboxClient({ fetch, telemetry: false });
    const sb = await client.create();
    const res = await sb.ports!.fetch(3000, "/x");
    expect(res.status).toBe(302);
    // One request only: the cross-origin target is never fetched.
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).origin).toBe(
      `https://3000-${sb.id}.memory.local`
    );
  });
});

describe("client v2", () => {
  it("builds an inline template once and reuses it by content hash", async () => {
    const provider = memory();
    let builds = 0;
    const tpl = provider.templates!;
    const counting: SandboxProvider = {
      ...provider,
      templates: {
        ...tpl,
        build: (spec, opts, ctx) => {
          builds++;
          return tpl.build(spec, opts, ctx);
        },
      },
    } as SandboxProvider;
    const client = createSandboxClient({
      provider: counting,
      telemetry: false,
    });
    const template = {
      source: {
        context: { "hello.txt": "hey" },
        dockerfile: "FROM x\nCOPY hello.txt /app/hello.txt",
      },
    };
    const events: string[] = [];
    const [a, b] = await Promise.all([
      client.create({ onTemplateEvent: (e) => events.push(e.type), template }),
      client.create({ template }),
    ]);
    const c = await client.create({ template });
    expect(builds).toBe(1);
    expect(events).toContain("log");
    for (const sb of [a, b, c]) {
      expect(await (await sb.files.read("/app/hello.txt")).text()).toBe("hey");
    }
  });

  it("rejects template sources the provider does not accept", async () => {
    const provider = memory();
    const client = createSandboxClient({
      provider: {
        ...provider,
        flags: { ...provider.flags, templateSources: ["image"] },
      },
      telemetry: false,
    });
    await expect(
      client.templates!.build({ source: { dockerfile: "FROM x" } })
    ).rejects.toBeInstanceOf(NotSupportedError);
  });

  it("emulates getOrCreate via list + metadata", async () => {
    const provider = memory();
    const { getOrCreate: _drop, ...noNative } = provider;
    const client = createSandboxClient({
      provider: noNative,
      telemetry: false,
    });
    const a = await client.getOrCreate({ name: "desk" });
    const b = await client.getOrCreate({ name: "desk" });
    const other = await client.getOrCreate({ name: "other" });
    expect(a.id).toBe(b.id);
    expect(other.id).not.toBe(a.id);
  });

  it("connect({ resume: true }) wakes a paused sandbox", async () => {
    const client = createSandboxClient({ telemetry: false });
    const sb = await client.create();
    await sb.pause();
    const again = await client.connect(sb.id, { resume: true });
    expect((await again.getInfo()).state).toBe("running");
  });

  it("maps deprecated ttlMs/onIdle into lifecycle", async () => {
    let seen: unknown;
    const provider = memory();
    const client = createSandboxClient({
      provider: {
        ...provider,
        create: (spec, ctx) => {
          seen = spec;
          return provider.create(spec, ctx);
        },
      },
      telemetry: false,
    });
    await client.create({ onIdle: "pause", ttlMs: 60_000 });
    expect(seen).toMatchObject({
      lifecycle: { maxAgeMs: 60_000, onIdle: "pause" },
      onIdle: "pause",
      ttlMs: 60_000,
    });
  });

  it("verify() reports success and NotSupported without throwing", async () => {
    expect(
      await createSandboxClient({ telemetry: false }).verify()
    ).toMatchObject({
      ok: true,
    });
    const { verify: _v, ...noVerify } = memory();
    const res = await createSandboxClient({
      provider: noVerify,
      telemetry: false,
    }).verify();
    expect(res.ok).toBe(false);
  });

  it("ports.fetch never exposes a port publicly as a side effect", async () => {
    const calls: string[] = [];
    const client = createSandboxClient({
      fetch: (async (url: string) => {
        calls.push(String(url));
        return new Response("ok");
      }) as typeof fetch,
      telemetry: false,
    });
    const sb = await client.create();
    await sb.ports!.fetch(3000, "/health");
    const listed = await sb.ports!.list();
    expect(listed[0]!.auth?.type).toBe("query");
    expect(calls[0]).toContain("sbox_token=");
  });

  it("ports.fetch rejects paths that would leave the preview origin", async () => {
    const calls: { init?: RequestInit; url: string }[] = [];
    const client = createSandboxClient({
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ init, url: String(url) });
        return new Response("ok");
      }) as typeof fetch,
      telemetry: false,
    });
    const sb = await client.create();
    // A private preview (query-token auth) is used for the fallback fetch.
    for (const bad of [
      "//evil.example/x",
      "https://evil.example/x",
      "\\\\evil.example\\x",
      "relative/path",
    ]) {
      await expect(sb.ports!.fetch(3000, bad)).rejects.toMatchObject({
        code: "Validation",
      });
    }
    // Nothing was fetched at all: no request — and no preview credential —
    // ever left for a foreign origin.
    expect(calls).toEqual([]);

    // Same-origin paths still work, with the preview token attached.
    await sb.ports!.fetch(3000, "/api/x?y=1");
    const good = new URL(calls[0]!.url);
    expect(good.origin).toBe(`https://3000-${sb.id}.memory.local`);
    expect(good.pathname + good.search).toBe(
      `/api/x?y=1&sbox_token=tok_${sb.id}_3000`
    );
    // Encoded slashes stay on the origin; the SDK does not decode them.
    await sb.ports!.fetch(3000, "/%2F%2Fevil.example/x");
    const enc = new URL(calls[1]!.url);
    expect(enc.origin).toBe(good.origin);
    expect(enc.pathname).toBe("/%2F%2Fevil.example/x");
  });

  it("gates resume on the pause or stop capability", async () => {
    const provider = memory();
    const client = createSandboxClient({
      provider: {
        ...provider,
        capabilities: {
          ...provider.capabilities,
          pause: "unsupported",
          stop: "unsupported",
        },
      } as unknown as typeof provider,
      telemetry: false,
    });
    const sb = await client.create();
    await expect(sb.resume()).rejects.toBeInstanceOf(NotSupportedError);
  });
});

describe("provider-level error normalization", () => {
  it("routes create errors through mapError and retries mapped retryable ones", async () => {
    const base = memory();
    let calls = 0;
    const client = createSandboxClient({
      provider: {
        ...base,
        create: (spec, ctx) => {
          calls++;
          if (calls === 1) {
            throw new Error("rate limited (429)");
          }
          return base.create(spec, ctx);
        },
        mapError: (e) =>
          e instanceof Error && e.message.includes("429")
            ? new SandboxError("QuotaExceeded", e.message, {
                provider: "memory",
              })
            : undefined,
      },
      retry: { delayMs: () => 0 },
      telemetry: false,
    });
    await client.create();
    expect(calls).toBe(2);
  });

  it("does NOT retry unmapped native create errors (avoids duplicate VMs)", async () => {
    const base = memory();
    let calls = 0;
    const client = createSandboxClient({
      provider: {
        ...base,
        create: () => {
          calls++;
          throw new Error("something odd");
        },
      },
      retry: { delayMs: () => 0 },
      telemetry: false,
    });
    const err = await client.create().catch((e: unknown) => e);
    expect(calls).toBe(1);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).retryable).toBe(false);
  });
});

describe("exec handle failures", () => {
  const failing = (): DriverExec => ({
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(new Error("stream broke")),
    }),
    kill: async () => {},
    pid: Promise.resolve("1"),
  });

  it("an iterator-only consumer sees the error with no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const drain = async () => {
        for await (const _ of createExecHandle(failing())) {
          // drain
        }
      };
      await expect(drain()).rejects.toThrow("stream broke");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("awaiting the handle still rejects", async () => {
    await expect(createExecHandle(failing())).rejects.toThrow("stream broke");
  });
});

describe("ports.expose visibility", () => {
  it("passes an omitted visibility through as undefined; explicit values win", async () => {
    const base = memory();
    const seen: (boolean | undefined)[] = [];
    const client = createSandboxClient({
      provider: {
        ...base,
        create: async (spec, ctx) => {
          const h = await base.create(spec, ctx);
          const expose = h.exposePort!.bind(h);
          h.exposePort = (port, o, c) => {
            seen.push(o.private);
            return expose(port, o, c);
          };
          return h;
        },
      },
      telemetry: false,
    });
    const sb = await client.create();
    await sb.ports!.expose(3000);
    await sb.ports!.expose(3000, { visibility: "public" });
    await sb.ports!.expose(3000, { visibility: "private" });
    await sb.ports!.expose(3000, { private: true });
    await sb.ports!.expose(3000, { private: true, visibility: "public" });
    expect(seen).toEqual([undefined, false, true, true, false]);
  });
});
