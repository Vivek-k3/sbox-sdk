/**
 * Runs the REAL `@rivet-dev/agentos-core` package: agentOS is embedded and
 * needs no credentials, so these run in the normal suite wherever the runtime
 * can boot (Node >= 22, macOS or Linux glibc, x64/arm64). Elsewhere they skip;
 * the fake-SDK tests in agentos.test.ts stay unconditional.
 */
import { afterAll, describe, expect, it } from "vitest";

import { SandboxError } from "../adapter/index.js";
import { runConformance } from "../conformance/index.js";
import { createSandboxClient } from "../index.js";
import { AGENTOS_CAPS, agentos } from "./index.js";
import { agentosSupported } from "./live.js";

const supported = agentosSupported();
const T = 120_000;

const fetchCmd = (url: string) =>
  `node -e "fetch('${url}').then(r=>console.log('status', r.status)).catch(e=>console.log('blocked', String(e.cause && e.cause.message)))"`;

describe.runIf(supported)(
  "agentos adapter (real @rivet-dev/agentos-core)",
  () => {
    const provider = agentos();
    const client = createSandboxClient({ provider, telemetry: false });

    afterAll(async () => {
      await client.dispose();
    });

    it(
      "passes the shared conformance suite",
      async () => {
        const report = await runConformance(agentos(), {
          expectedCaps: AGENTOS_CAPS,
          live: true,
        });
        const failed = report.checks.filter((c) => !c.ok);
        expect(failed).toEqual([]);
        const names = report.checks.map((c) => c.name);
        expect(names).toContain("pty: interactive echo + exit code");
        expect(names).toContain("fork: clone sees parent files");
        expect(names).toContain("snapshots: create returns a ref");
        expect(names).toContain("exec: timeoutMs rejects with Timeout");
      },
      T
    );

    it(
      "boots a guest with bash, node and python as the agentos user",
      async () => {
        const sb = await client.create({ env: { GREETING: "hi there" } });
        const r = await sb.commands.run(
          'echo "$GREETING"; whoami; bash -c \'echo bash=$BASH_VERSION\' | cut -c1-6; node -e "console.log(1+1)"; python3 -c "print(2*3)"'
        );
        expect(r.exitCode).toBe(0);
        expect(r.stdout.split("\n").slice(0, 5)).toEqual([
          "hi there",
          "agentos",
          "bash=5",
          "2",
          "6",
        ]);
        await sb.destroy();
      },
      T
    );

    it(
      "maps agentOS errors onto the taxonomy and refuses destroyed VMs",
      async () => {
        const sb = await client.create();
        await expect(sb.files.read("/tmp/nope")).rejects.toMatchObject({
          code: "NotFound",
        });
        await expect(sb.files.stat("/tmp/nope")).rejects.toMatchObject({
          code: "NotFound",
        });
        await sb.files.mkdir("/tmp/full/sub", { recursive: true });
        await expect(sb.files.remove("/tmp/full")).rejects.toMatchObject({
          code: "Conflict",
        });
        // Removing a missing path is a no-op, like other adapters.
        await sb.files.remove("/tmp/never-existed");
        const id = sb.id;
        await sb.destroy();
        await expect(client.connect(id)).rejects.toMatchObject({
          code: "NotFound",
        });
        await expect(sb.commands.run("echo hi")).rejects.toMatchObject({
          code: "NotFound",
        });
        await expect(sb.files.read("/tmp/x")).rejects.toBeInstanceOf(
          SandboxError
        );
      },
      T
    );

    it(
      "keeps code contexts stateful in python, javascript and typescript",
      async () => {
        const sb = await client.create();
        const py = await sb.code.createContext({ language: "python" });
        await sb.code.runCode("x = 41", { context: py });
        const pyOut = await sb.code.runCode("print(x + 1)", { context: py });
        expect(pyOut.logs.stdout.join("")).toBe("42\n");

        const js = await sb.code.createContext({ language: "javascript" });
        await sb.code.runCode(
          "const n = 5; function twice(v) { return v * 2 }",
          {
            context: js,
          }
        );
        const jsOut = await sb.code.runCode("console.log(twice(n))", {
          context: js,
        });
        expect(jsOut.logs.stdout.join("")).toBe("10\n");

        const ts = await sb.code.runCode(
          "const v: number = 7; console.log(v * 6)",
          { language: "typescript" }
        );
        expect(ts.logs.stdout.join("")).toBe("42\n");

        const chunks: string[] = [];
        const failed = await sb.code.runCode(
          "print('before')\nraise ValueError('boom')",
          { onStdout: (c) => chunks.push(c) }
        );
        expect(failed.error).toMatchObject({
          name: "ValueError",
          value: "boom",
        });
        expect(failed.logs.stdout.join("")).toBe("before\n");
        expect(chunks.join("")).toBe("before\n");

        const jsErr = await sb.code.runCode("throw new TypeError('bad')", {
          language: "js",
        });
        expect(jsErr.error).toMatchObject({ name: "TypeError", value: "bad" });
        await sb.destroy();
      },
      T
    );

    it(
      "applies spec.network as agentOS permission rules",
      async () => {
        const blocked = await client.create({ network: { mode: "block-all" } });
        const b = await blocked.commands.run(fetchCmd("https://example.com"));
        expect(b.stdout).toContain("blocked");
        await blocked.destroy();

        const listed = await client.create({
          network: { domains: ["example.com"], mode: "allow-list" },
        });
        const ok = await listed.commands.run(fetchCmd("https://example.com"));
        const other = await listed.commands.run(
          fetchCmd("https://example.org")
        );
        // Loopback and listening stay allowed under an allow-list. The host
        // can reach a listener only in a process agentOS spawned directly (not
        // a shell's child), hence raw().process.spawn for the escape hatch.
        const vm = listed.raw();
        const server = await vm.process.spawn("node", [
          "-e",
          "require('http').createServer((q,s)=>s.end('local-ok')).listen(3111)",
        ]);
        await new Promise((r) => setTimeout(r, 1500));
        const local = await listed.commands.run(
          "node -e \"fetch('http://127.0.0.1:3111/').then(r=>r.text()).then(console.log)\""
        );
        const fromHost = await vm.fetch(3111, new Request("http://vm/"));
        expect(await fromHost.text()).toBe("local-ok");
        await vm.process.kill(server.pid);
        await vm.process.wait(server.pid);
        await listed.destroy();
        expect(other.stdout).toContain("blocked");
        expect(local.stdout.trim()).toBe("local-ok");
        // Outbound internet may be unavailable where the suite runs; only
        // assert the allowed host wasn't blocked by policy.
        expect(ok.stdout).not.toContain("blocked by network");
      },
      T
    );

    it(
      "boots new VMs from in-memory filesystem snapshots",
      async () => {
        const sb = await client.create({ metadata: { role: "parent" } });
        await sb.files.write("/workspace/state.txt", "v1");
        await sb.files.write("/tmp/gone.txt", "x");
        await sb.files.remove("/tmp/gone.txt");
        const snap = await sb.snapshots.create({ name: "base" });
        expect(snap).toMatchObject({ includesMemory: false, name: "base" });
        expect(await sb.snapshots.list()).toHaveLength(1);
        await sb.files.write("/workspace/state.txt", "v2");

        const child = await client.create({ fromSnapshot: snap });
        expect(
          await (await child.files.read("/workspace/state.txt")).text()
        ).toBe("v1");
        expect(await child.files.exists("/tmp/gone.txt")).toBe(false);
        const r = await child.commands.run(
          "ls /bin | grep -c . && bash -c 'echo ok'"
        );
        expect(r.exitCode).toBe(0);
        expect(r.stdout.trim().endsWith("ok")).toBe(true);

        await sb.snapshots.delete(snap);
        await expect(
          client.create({ fromSnapshot: snap.id })
        ).rejects.toMatchObject({ code: "NotFound" });
        await child.destroy();
        await sb.destroy();
      },
      T
    );

    it(
      "runs a custom PTY command and streams stdin to spawned processes",
      async () => {
        const sb = await client.create();
        const pty = await sb.pty.create({ cmd: "sh" });
        let out = "";
        const reader = (async () => {
          for await (const chunk of pty) {
            out += new TextDecoder().decode(chunk);
          }
        })();
        await pty.write("echo pty-$((6*7)); exit 3\n");
        expect(await pty.wait()).toEqual({ exitCode: 3 });
        await reader;
        expect(out).toContain("pty-42");

        const p = await sb.commands.spawn("read line; echo got:$line");
        await p.writeStdin("hello\n");
        const res = await p.wait();
        expect(res.stdout.trim()).toBe("got:hello");
        await sb.destroy();
      },
      T
    );

    it(
      "finds VMs by name and metadata within the provider",
      async () => {
        const a = await client.getOrCreate({
          metadata: { team: "x" },
          name: "agentos-named",
        });
        const b = await client.getOrCreate({ name: "agentos-named" });
        expect(b.id).toBe(a.id);
        const ids: string[] = [];
        for await (const info of client.list({ metadata: { team: "x" } })) {
          ids.push(info.id);
        }
        expect(ids).toEqual([a.id]);
        await a.destroy();
      },
      T
    );
  }
);
