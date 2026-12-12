import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
/** Real SDK and grpc-js over a loopback HTTP/2 gRPC server. No account required. */
import { createServer } from "node:http2";
import type { ServerHttp2Session, ServerHttp2Stream } from "node:http2";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  ExecChunk,
  CreateVmRequest,
} from "../../node_modules/@boxd-sh/sdk/dist/_generated/definitions.js";
import type { CallContext } from "../adapter/index.js";
import { createSandboxClient } from "../index.js";
import { boxd, mapBoxdError } from "./index.js";

// The optional SDK declares Node >=20. Keep loading it inside this gate;
// the MiniShell fake tests have no runtime SDK import.
const sdkSupported = Number(process.versions.node.split(".")[0]) >= 20;
const ctx = (): CallContext => ({ attempt: 1, fetch: globalThis.fetch });
type Wire =
  typeof import("../../node_modules/@boxd-sh/sdk/dist/_generated/definitions.js");
let wire: Wire;
let endpoint = "";
const server = createServer();
const sessions = new Set<ServerHttp2Session>();
const methods: string[] = [];
const input: ExecChunk[] = [];
const creates: CreateVmRequest[] = [];
const files = new Map<string, Uint8Array>();
let listStatus = 0;
let cancelled = 0;
let truncate = false;
function frame(data: Uint8Array): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}
function respond(stream: ServerHttp2Stream, status = 0) {
  stream.respond(
    { ":status": 200, "content-type": "application/grpc" },
    { waitForTrailers: true }
  );
  stream.on("wantTrailers", () =>
    stream.sendTrailers({
      "grpc-status": String(status),
      ...(status ? { "grpc-message": "local-test-error" } : {}),
    })
  );
}
function send(stream: ServerHttp2Stream, data: Uint8Array) {
  if (!stream.destroyed) {
    stream.write(frame(data));
  }
}
function handle(method: string, stream: ServerHttp2Stream, data: Uint8Array) {
  methods.push(method);
  switch (method) {
    case "CreateVm": {
      const req = wire.CreateVmRequest.decode(data);
      creates.push(req);
      respond(stream);
      send(
        stream,
        wire.CreateVmResponse.encode(
          wire.CreateVmResponse.create({
            vmId: "local-vm",
            name: req.name,
            status: "running",
            machine: {
              vmId: "local-vm",
              name: req.name,
              status: "running",
              os: "linux",
              labels: req.spec?.labels ?? req.labels,
              deleteAtMs: req.deleteAfterSecs
                ? Date.now() + req.deleteAfterSecs * 1000
                : 0,
            },
          })
        ).finish()
      );
      stream.end();
      break;
    }
    case "DestroyVm": {
      respond(stream);
      send(stream, wire.DestroyVmResponse.encode({}).finish());
      stream.end();
      break;
    }
    case "ListVms": {
      respond(stream, listStatus);
      send(
        stream,
        wire.ListVmsResponse.encode(wire.ListVmsResponse.create()).finish()
      );
      stream.end();
      break;
    }
    case "GetVm": {
      respond(stream);
      send(
        stream,
        wire.GetVmResponse.encode(
          wire.GetVmResponse.create({
            vmId: "local-vm",
            name: "local",
            status: "running",
            accessDomain: "example.test",
            os: "linux",
            labels: { test: "local" },
          })
        ).finish()
      );
      stream.end();
      break;
    }
    case "Exec": {
      const chunk = wire.ExecChunk.decode(data);
      input.push(chunk);
      if (chunk.command) {
        respond(stream);
        if (chunk.command === "true") {
          send(
            stream,
            wire.ExecChunk.encode(
              wire.ExecChunk.create({ exitCode: 0 })
            ).finish()
          );
          stream.end();
        } else if (chunk.command.includes("sleep") || chunk.tty) {
          stream.on("close", () => {
            if (stream.rstCode !== 0) {
              cancelled++;
            }
          });
        } else {
          send(
            stream,
            wire.ExecChunk.encode(
              wire.ExecChunk.create({ data: new TextEncoder().encode("out\n") })
            ).finish()
          );
          send(
            stream,
            wire.ExecChunk.encode(
              wire.ExecChunk.create({
                data: new TextEncoder().encode("err\n"),
                isStderr: true,
              })
            ).finish()
          );
          send(
            stream,
            wire.ExecChunk.encode(
              wire.ExecChunk.create({ exitCode: 3 })
            ).finish()
          );
          stream.end();
        }
      } else if (chunk.data.length) {
        // Echo PTY bytes unchanged, including invalid UTF-8.
        send(
          stream,
          wire.ExecChunk.encode(
            wire.ExecChunk.create({ data: chunk.data })
          ).finish()
        );
      }
      break;
    }
    case "UploadFile": {
      const req = wire.UploadFileRequest.decode(data);
      files.set(req.path, req.data);
      respond(stream);
      send(
        stream,
        wire.UploadFileResponse.encode({
          bytesWritten: req.data.length,
        }).finish()
      );
      stream.end();
      break;
    }
    case "DownloadFileStream": {
      const req = wire.DownloadFileRequest.decode(data);
      const body = files.get(req.path) ?? new Uint8Array();
      respond(stream);
      const end = truncate ? body.length - 1 : body.length;
      for (let pos = 0; pos < end; pos += 1024 * 1024) {
        send(
          stream,
          wire.DownloadFileChunk.encode({
            totalSize: pos === 0 ? body.length : 0,
            data: body.subarray(pos, Math.min(pos + 1024 * 1024, end)),
          }).finish()
        );
      }
      stream.end();
      break;
    }
    default: {
      respond(stream, 12);
      stream.end();
    }
  }
}
server.on("session", (session) => {
  sessions.add(session);
  session.on("close", () => sessions.delete(session));
});
server.on("stream", (stream: ServerHttp2Stream, headers) => {
  stream.on("error", () => {});
  const method = String(headers[":path"]).split("/").pop() ?? "";
  let buffer = Buffer.alloc(0);
  const uploads: Uint8Array[] = [];
  let path = "";
  stream.on("data", (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
      const len = buffer.readUInt32BE(1);
      const body = buffer.subarray(5, 5 + len);
      buffer = buffer.subarray(5 + len);
      if (method === "UploadFileStream") {
        const chunk = wire.UploadFileChunk.decode(body);
        path ||= chunk.path;
        uploads.push(chunk.data);
        methods.push(method);
      } else {
        handle(method, stream, body);
      }
    }
  });
  stream.on("end", () => {
    if (method === "UploadFileStream") {
      const body = Buffer.concat(uploads);
      files.set(path, body);
      respond(stream);
      send(
        stream,
        wire.UploadFileResponse.encode({ bytesWritten: body.length }).finish()
      );
      stream.end();
    }
  });
});

describe.runIf(sdkSupported)("boxd real SDK transport", () => {
  it("maps a create spec through the real SDK protobuf and probes exec readiness", async () => {
    const p = boxd({ token: "local-test-token", baseUrl: endpoint });
    try {
      const h = await p.create(
        {
          name: "wire-create",
          metadata: { project: "test" },
          env: { APP: "agent" },
          resources: { vcpus: 2, memoryMB: 8192 },
          network: { mode: "block-all" },
          lifecycle: { maxAgeMs: 2500, idleTimeoutMs: 1500 },
          ports: [3000],
          volumes: [{ id: "disk-local", mountPath: "/data", readOnly: true }],
        },
        ctx()
      );
      expect(creates.at(-1)).toMatchObject({
        name: "wire-create",
        deleteAfterSecs: 3,
        spec: {
          size: "2x8",
          labels: { project: "test" },
          env: { APP: "agent" },
          egress: ["none"],
        },
        config: {
          volumes: [
            { diskId: "disk-local", mountPath: "/data", readOnly: true },
          ],
          srf: { autoSuspendTimeoutSecs: 2 },
          network: { proxies: [{ name: "sbox-3000", port: 3000 }] },
        },
      });
      expect(input.some((e) => e.command === "true")).toBe(true);
      await h.destroy(ctx());
    } finally {
      await p.dispose!();
    }
  });

  it("bundles for edge import while keeping gRPC lazy and external", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sbox-boxd-edge-"));
    try {
      const req = createRequire(import.meta.url);
      const vite = createRequire(
        createRequire(req.resolve("vitest")).resolve("vite")
      );
      const cli = vite.resolve("esbuild/bin/esbuild");
      const bundle = join(dir, "adapter.mjs");
      // On Windows `bin/esbuild` is a Node shim (no .exe), which execFile cannot
      // spawn directly; run it through node. Elsewhere it may be the native
      // binary (esbuild swaps it in on install), so keep spawning it directly.
      const esbuildBin = process.env.ESBUILD_BINARY_PATH;
      const [exe, exeArgs] =
        esbuildBin || process.platform !== "win32"
          ? [esbuildBin ?? cli, []]
          : [process.execPath, [cli]];
      await promisify(execFile)(exe, [
        ...exeArgs,
        fileURLToPath(new URL("index.ts", import.meta.url)),
        "--bundle",
        "--format=esm",
        "--platform=browser",
        "--external:@boxd-sh/sdk",
        "--external:node:*",
        `--outfile=${bundle}`,
      ]);
      const loader = join(dir, "deny-node.mjs");
      await writeFile(
        loader,
        `export function resolve(s,c,next) { if(s.startsWith("node:") || s === "@boxd-sh/sdk") throw new Error("eager Node or SDK import: " + s); return next(s,c); }`
      );
      const script = `globalThis.process = undefined; const {boxd} = await import(${JSON.stringify(pathToFileURL(bundle).href)}); const p = boxd(); if(p.name !== "boxd" || p.capabilities.pty !== "native") throw new Error("bad provider"); console.log("lazy-edge-import-ok");`;
      const result = await promisify(execFile)(process.execPath, [
        "--experimental-loader",
        pathToFileURL(loader).href,
        "--input-type=module",
        "-e",
        script,
      ]);
      expect(result.stdout.trim()).toBe("lazy-edge-import-ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  beforeAll(async () => {
    wire =
      await import("../../node_modules/@boxd-sh/sdk/dist/_generated/definitions.js");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("local gRPC port unavailable");
    }
    endpoint = `http://127.0.0.1:${address.port}`;
  });
  afterAll(async () => {
    for (const session of sessions) {
      session.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it("verifies through actual gRPC without creating and normalizes wire auth failure", async () => {
    const p = boxd({ token: "local-test-token", baseUrl: endpoint });
    try {
      const before = methods.length;
      await p.verify!(ctx());
      expect(methods.slice(before)).toEqual(["ListVms"]);
      listStatus = 16;
      await expect(p.verify!(ctx())).rejects.toMatchObject({
        code: "Unauthorized",
      });
    } finally {
      listStatus = 0;
      await p.dispose!();
    }
  });
  it("preserves separate streams and a real nonzero exit over the real SDK", async () => {
    const client = createSandboxClient({
      provider: boxd({ token: "local-test-token", baseUrl: endpoint }),
      telemetry: false,
    });
    try {
      const s = await client.connect("local-vm");
      const result = await s.commands.run("echo out; echo err >&2; exit 3", {
        cwd: "/tmp",
        env: { TEST: "a b" },
      });
      expect(result).toMatchObject({
        stdout: "out\n",
        stderr: "err\n",
        exitCode: 3,
      });
      expect(input.at(-1)?.command).toContain("TEST");
    } finally {
      await client.dispose();
    }
  });
  it("uses native binary and streaming uploads/downloads across the 3 MiB boundary", async () => {
    const client = createSandboxClient({
      provider: boxd({ token: "local-test-token", baseUrl: endpoint }),
      telemetry: false,
    });
    try {
      const s = await client.connect("local-vm");
      for (const length of [256, 5 * 1024 * 1024]) {
        const bytes = Uint8Array.from({ length }, (_, i) => i % 256);
        await s.files.write("/binary", bytes);
        const got = await (await s.files.read("/binary")).bytes();
        expect(Buffer.compare(Buffer.from(got), Buffer.from(bytes))).toBe(0);
      }
      expect(methods).toContain("UploadFile");
      expect(methods).toContain("UploadFileStream");
      truncate = true;
      await expect(s.files.read("/binary")).rejects.toMatchObject({
        code: "Provider",
      });
    } finally {
      truncate = false;
      await client.dispose();
    }
  });
  it("kills a live gRPC call on timeout and disposes channels", async () => {
    const client = createSandboxClient({
      provider: boxd({ token: "local-test-token", baseUrl: endpoint }),
      telemetry: false,
    });
    try {
      const s = await client.connect("local-vm");
      await expect(
        s.commands.run("sleep 30", { timeoutMs: 100 })
      ).rejects.toMatchObject({ code: "Timeout" });
      await new Promise((r) => setTimeout(r, 20));
      expect(cancelled).toBeGreaterThan(0);
    } finally {
      await client.dispose();
    }
  });
  it("settles cancellation before the SDK's async stream dial", async () => {
    const p = boxd({ token: "local-test-token", baseUrl: endpoint });
    try {
      const h = await p.connect("local-vm", ctx());
      const controller = new AbortController();
      const exec = h.exec(
        "sleep 30",
        { cwd: "/tmp" },
        { ...ctx(), signal: controller.signal }
      );
      controller.abort();
      const read = async () => {
        for await (const _event of exec) {
          /* drain */
        }
      };
      await expect(read()).rejects.toMatchObject({ code: "Timeout" });
    } finally {
      await p.dispose!();
    }
  });
  it("keeps PTY bytes exact and sends native stdin and resize frames", async () => {
    const p = boxd({ token: "local-test-token", baseUrl: endpoint });
    try {
      const h = await p.connect("local-vm", ctx());
      const tty = await h.createPty!({ cols: 100, rows: 30 }, ctx());
      const output = tty.output[Symbol.asyncIterator]();
      const waiting = output.next();
      await tty.resize(120, 40);
      const bytes = new Uint8Array([0, 128, 255]);
      await tty.write(bytes);
      const read = await waiting;
      expect(read.value && [...read.value]).toEqual([...bytes]);
      expect(
        input.some((e) => e.windowChange && e.cols === 120 && e.rows === 40)
      ).toBe(true);
      await tty.kill();
      await expect(tty.wait()).rejects.toMatchObject({ code: "Timeout" });
    } finally {
      await p.dispose!();
    }
  });
  it("keeps the web SDK's interactive restriction explicit", async () => {
    const { Boxd: WebBoxd } = await import("@boxd-sh/sdk/web");
    const c = new WebBoxd({ token: "local-test-token", baseURL: endpoint });
    try {
      expect(() => c.machines.streamExec("x", { command: "echo hi" })).toThrow(
        /full-duplex/
      );
    } finally {
      await c.close();
    }
  });
  it("normalizes real SDK errors with HTTP exchange status and filesystem errno", async () => {
    const { APIStatusError, MachineFileNotFoundError } =
      await import("@boxd-sh/sdk");
    expect(
      mapBoxdError(new APIStatusError("busy", undefined, { httpStatus: 429 }))
    ).toMatchObject({ code: "QuotaExceeded", retryable: true });
    expect(mapBoxdError(new MachineFileNotFoundError("missing"))).toMatchObject(
      { code: "NotFound" }
    );
  });
});
