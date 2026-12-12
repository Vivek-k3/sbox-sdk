/**
 * Offline tests for the tail streamer: a real `/bin/sh` transport proves the
 * scripts are correct, and a scripted fake transport drives the failure paths
 * (above all: the user's command never runs twice).
 */
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { bytesToBase64 } from "./encoding.js";
import { SandboxError } from "./errors.js";
import { createExecHandle } from "./exec.js";
import { AsyncQueue } from "./stream.js";
import {
  buildTailInner,
  buildTailKill,
  buildTailLaunch,
  buildTailPoll,
  buildTailProbeCheck,
  createTailStreamer,
  normalizeSignal,
  resolveTailStreaming,
  TAIL_FAIL,
  TAIL_OK,
} from "./tail-exec.js";
import type { TailStreamerConfig, TailTransport } from "./tail-exec.js";
import type {
  CallContext,
  DriverExec,
  ExecOptions,
  OutputEvent,
} from "./types.js";

const enc = new TextEncoder();
const b64 = (s: string): string => bytesToBase64(enc.encode(s));
const ctx: CallContext = { attempt: 1, fetch: globalThis.fetch };

interface LogEntry {
  cmd: string;
  opts: ExecOptions;
  ctx: CallContext;
}

/** Which phase a generated command belongs to (the scripts are ours). */
function classify(cmd: string): string {
  if (cmd.includes("printf O:")) {
    return "poll";
  }
  if (cmd.includes("umask 077")) {
    return "launch";
  }
  if (cmd.includes("command -v nohup")) {
    return "probe";
  }
  if (cmd.includes("if kill -0")) {
    return "check";
  }
  if (cmd.includes("kill -s")) {
    return "kill";
  }
  if (cmd.includes("rm -rf")) {
    return "cleanup";
  }
  return "user";
}

function fromEvents(events: OutputEvent[]): DriverExec {
  const q = new AsyncQueue<OutputEvent>();
  for (const ev of events) {
    q.push(ev);
  }
  q.close();
  return {
    kill: () => Promise.resolve(),
    pid: Promise.resolve("transport-pid"),
    [Symbol.asyncIterator]: () => q.iterator(),
  };
}

/** A fire-once DriverExec, exactly like the providers this targets. */
function canned(stdout: string, exitCode = 0, stderr = ""): DriverExec {
  const events: OutputEvent[] = [];
  if (stdout) {
    events.push({ data: stdout, type: "stdout" });
  }
  if (stderr) {
    events.push({ data: stderr, type: "stderr" });
  }
  events.push({ exitCode, type: "exit" });
  return fromEvents(events);
}

function thrower(reason: unknown): DriverExec {
  const q = new AsyncQueue<OutputEvent>();
  q.fail(reason);
  return {
    kill: () => Promise.resolve(),
    pid: Promise.resolve(""),
    [Symbol.asyncIterator]: () => q.iterator(),
  };
}

/** A poll response, shaped the way the poll script prints it. */
function pollResp(
  out: string,
  err: string,
  state: string,
  pid = "4242"
): string {
  return `O:${b64(out)}\nE:${b64(err)}\nP:${pid}\nR:${state}\n`;
}

async function drain(source: DriverExec): Promise<OutputEvent[]> {
  const events: OutputEvent[] = [];
  for await (const ev of source) {
    events.push(ev);
  }
  return events;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixture 1: a real /bin/sh
// ---------------------------------------------------------------------------

const scratch = mkdtempSync(join(tmpdir(), "sbox-tail-"));
afterAll(() => rmSync(scratch, { force: true, recursive: true }));

function realSh(log: LogEntry[]): TailTransport {
  return (cmd, opts, c) => {
    log.push({ cmd, ctx: c, opts });
    const q = new AsyncQueue<OutputEvent>();
    execFile(
      "/bin/sh",
      ["-c", cmd],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (stdout) {
          q.push({ data: stdout, type: "stdout" });
        }
        if (stderr) {
          q.push({ data: stderr, type: "stderr" });
        }
        const code = err && typeof err.code === "number" ? err.code : 0;
        q.push({ exitCode: code, type: "exit" });
        q.close();
      }
    );
    return {
      kill: () => Promise.resolve(),
      pid: Promise.resolve(""),
      [Symbol.asyncIterator]: () => q.iterator(),
    };
  };
}

function realStreamer(overrides: Partial<TailStreamerConfig> = {}) {
  const log: LogEntry[] = [];
  const streamer = createTailStreamer({
    provider: "test",
    streaming: { maxPollMs: 60, minPollMs: 20, tmpDir: scratch },
    transport: realSh(log),
    ...overrides,
  });
  return { log, streamer };
}

function realTail(command: string, opts: ExecOptions = {}) {
  const { log, streamer } = realStreamer();
  return { log, source: streamer.exec(command, opts, ctx) };
}

describe("tail streaming over a real /bin/sh", () => {
  it("streams output incrementally rather than all at once", async () => {
    const { source } = realTail("echo one; sleep 0.6; echo two");
    const stamps: { at: number; ev: OutputEvent }[] = [];
    const t0 = Date.now();
    for await (const ev of source) {
      stamps.push({ at: Date.now() - t0, ev });
    }
    const one = stamps.find(
      (s) => s.ev.type === "stdout" && s.ev.data.includes("one")
    );
    const two = stamps.find(
      (s) => s.ev.type === "stdout" && s.ev.data.includes("two")
    );
    const exit = stamps.find((s) => s.ev.type === "exit");
    expect(one && two && exit).toBeTruthy();
    expect(one!.at).toBeLessThan(two!.at);
    expect(exit!.at - one!.at).toBeGreaterThan(300);
  }, 20_000);

  it("keeps stdout and stderr apart and reports the exit code", async () => {
    const result = await createExecHandle(
      realTail("echo out; echo err >&2; exit 7").source
    );
    expect(result.stdout.trim()).toBe("out");
    expect(result.stderr.trim()).toBe("err");
    expect(result.exitCode).toBe(7);
  }, 20_000);

  it("reports zero and non-zero exits as data, never throwing", async () => {
    expect((await createExecHandle(realTail("true").source)).exitCode).toBe(0);
    expect((await createExecHandle(realTail("false").source)).exitCode).toBe(1);
  }, 20_000);

  it("reports shell syntax errors as command results", async () => {
    const result = await createExecHandle(
      realTail("echo 'unterminated").source
    );
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toBe("");
  }, 20_000);

  it("survives quoting torture in the user command", async () => {
    const cmd = `echo "it's \\$HOME \\\`x\\\` fine" # trailing\necho second`;
    const result = await createExecHandle(realTail(cmd).source);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("it's $HOME `x` fine");
    expect(result.stdout).toContain("second");
  }, 20_000);

  it("bakes cwd/env into the command and sends neither to the transport", async () => {
    const { log, source } = realTail("pwd; echo $SBOX_X", {
      cwd: scratch,
      env: { SBOX_X: "hello" },
    });
    const result = await createExecHandle(source);
    expect(result.stdout).toContain(scratch.split("/").at(-1));
    expect(result.stdout).toContain("hello");
    expect(log.length).toBeGreaterThan(1);
    for (const entry of log) {
      expect(entry.opts.cwd).toBeUndefined();
      expect(entry.opts.env).toBeUndefined();
    }
  }, 20_000);

  it("drains output larger than maxChunkBytes across polls", async () => {
    const n = 50_000;
    const { streamer } = realStreamer({
      streaming: {
        maxChunkBytes: 4096,
        maxPollMs: 60,
        minPollMs: 20,
        tmpDir: scratch,
      },
    });
    const result = await createExecHandle(
      streamer.exec(`yes a | head -c ${n}`, {}, ctx)
    );
    expect(result.stdout.length).toBe(n);
    expect(result.exitCode).toBe(0);
  }, 30_000);

  it("decodes multibyte UTF-8 split across poll boundaries", async () => {
    // maxChunkBytes: 3 guarantees a 3-byte "€" straddles a poll boundary.
    const { streamer } = realStreamer({
      streaming: { maxChunkBytes: 2, minPollMs: 5, tmpDir: scratch },
    });
    const result = await createExecHandle(
      streamer.exec("printf '€€€€'", {}, ctx)
    );
    expect(result.stdout).toBe("€€€€");
  }, 30_000);

  it("passes NUL bytes through", async () => {
    const result = await createExecHandle(realTail(`printf 'a\\000b'`).source);
    expect(result.stdout).toBe(`a${String.fromCodePoint(0)}b`);
  }, 20_000);

  it("kill() terminates the command and reports the signal", async () => {
    const { log, source } = realTail("sleep 30");
    setTimeout(() => void source.kill("SIGTERM"), 600);
    const t0 = Date.now();
    const events = await drain(source);
    const exit = events.find((e) => e.type === "exit");
    expect(exit).toMatchObject({ signal: "SIGTERM", type: "exit" });
    expect((exit as { exitCode: number }).exitCode).toBe(143);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(log.some((e) => classify(e.cmd) === "kill")).toBe(true);
  }, 30_000);

  it("enforces timeoutMs itself: kills the command and rejects with Timeout", async () => {
    const t0 = Date.now();
    const err = await createExecHandle(
      realTail("sleep 30", { timeoutMs: 300 }).source
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).code).toBe("Timeout");
    expect((err as SandboxError).timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it("removes its run directory when the command finishes", async () => {
    const { source } = realTail("echo done");
    await createExecHandle(source);
    const id = await source.pid;
    // Cleanup runs after the exit event is delivered.
    for (let i = 0; i < 50 && existsSync(join(scratch, id)); i++) {
      await sleep(20);
    }
    expect(existsSync(join(scratch, id))).toBe(false);
  }, 20_000);

  it("resolves pid to the run id, which kill() by id accepts", async () => {
    const { streamer } = realStreamer();
    const source = streamer.exec("sleep 30", {}, ctx);
    const id = await source.pid;
    expect(streamer.owns(id)).toBe(true);
    await streamer.kill(id, "KILL", ctx);
    const events = await drain(source);
    // A kill through the streamer (another handle) is still reported as one.
    expect(events.at(-1)).toMatchObject({ signal: "SIGKILL", type: "exit" });
  }, 30_000);

  it("kill() sent while the wrapper is still booting is not lost", async () => {
    // `pid` resolves as soon as the launch exec returns, i.e. when the detached
    // wrapper has been started but may not have recorded its pid yet. Delay the
    // wrapper by 400 ms so every kill below lands inside that window.
    const log: LogEntry[] = [];
    const slowBoot = realSh(log);
    const transport: TailTransport = (cmd, opts, c) =>
      slowBoot(
        classify(cmd) === "launch"
          ? cmd.replaceAll(
              "trap : TERM INT HUP",
              "sleep 0.4; trap : TERM INT HUP"
            )
          : cmd,
        opts,
        c
      );
    const streamer = createTailStreamer({
      provider: "test",
      streaming: { maxPollMs: 60, minPollMs: 20, tmpDir: scratch },
      transport,
    });

    // By id, through the streamer.
    const byId = streamer.exec("sleep 20", {}, ctx);
    const id = await byId.pid;
    await streamer.kill(id, "KILL", ctx);
    const t0 = Date.now();
    const events = await drain(byId);
    expect(events.at(-1)).toMatchObject({ signal: "SIGKILL", type: "exit" });
    expect(Date.now() - t0).toBeLessThan(10_000);

    // On the handle itself.
    const direct = streamer.exec("sleep 20", {}, ctx);
    await direct.pid;
    await direct.kill("KILL");
    const t1 = Date.now();
    const directEvents = await drain(direct);
    expect(directEvents.at(-1)).toMatchObject({
      signal: "SIGKILL",
      type: "exit",
    });
    expect(Date.now() - t1).toBeLessThan(10_000);
  }, 30_000);

  it("kills a spawned process immediately, with no wait for the wrapper", async () => {
    // spawn() resolves as soon as the launch exec returns — before the
    // detached wrapper may have recorded its pid. The kill must not be lost.
    const { streamer } = realStreamer();
    const proc = await streamer.spawn("sleep 30", {}, ctx);
    const t0 = Date.now();
    await streamer.kill(proc.id, "SIGTERM", ctx);
    const events = await drain(proc);
    expect(events.at(-1)).toMatchObject({
      exitCode: 143,
      signal: "SIGTERM",
      type: "exit",
    });
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it("kill() landing between pid write and the child spawn is still honored", async () => {
    // Delay the wrapper between its pre-spawn check and the fork of the
    // user's command, so the kill lands in the window where a group signal
    // can only reach the wrapper itself (which ignores it). Without the
    // persisted `sig` marker the kill would be dropped and `sleep 30` would
    // run to completion.
    const log: LogEntry[] = [];
    const delayed = realSh(log);
    const transport: TailTransport = (cmd, opts, c) =>
      delayed(
        classify(cmd) === "launch"
          ? cmd.replaceAll("fi\nsh -c ", "fi\nsleep 0.8\nsh -c ")
          : cmd,
        opts,
        c
      );
    const streamer = createTailStreamer({
      provider: "test",
      streaming: { maxPollMs: 60, minPollMs: 20, tmpDir: scratch },
      transport,
    });
    const source = streamer.exec("sleep 30", {}, ctx);
    await source.pid;
    const t0 = Date.now();
    await source.kill("SIGTERM");
    const events = await drain(source);
    expect(events.at(-1)).toMatchObject({
      exitCode: 143,
      signal: "SIGTERM",
      type: "exit",
    });
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it("kill() survives past the boot retry budget via the recorded marker", async () => {
    // A kill during the pid-is-still-0 window records its signal in the run's
    // `sig` file; the wrapper honors it at its own checkpoint even after
    // sendKill's retry budget (bootTimeoutMs) is spent.
    const log: LogEntry[] = [];
    const slow = realSh(log);
    const transport: TailTransport = (cmd, opts, c) =>
      slow(
        classify(cmd) === "launch"
          ? cmd.replaceAll(
              "trap : TERM INT HUP",
              "sleep 0.4; trap : TERM INT HUP"
            )
          : cmd,
        opts,
        c
      );
    const streamer = createTailStreamer({
      bootTimeoutMs: 100,
      provider: "test",
      streaming: { maxPollMs: 60, minPollMs: 20, tmpDir: scratch },
      transport,
    });
    const proc = await streamer.spawn("sleep 30", {}, ctx);
    await streamer.kill(proc.id, "SIGTERM", ctx);
    // The wrapper exits its delayed boot at ~400 ms, past the 100 ms kill
    // budget; consume only after that so the poll loop's own boot deadline
    // does not fire first.
    await sleep(600);
    const events = await drain(proc);
    expect(events.at(-1)).toMatchObject({
      exitCode: 143,
      signal: "SIGTERM",
      type: "exit",
    });
  }, 30_000);

  it("SIGINT on a running command exits 130 and reports the signal", async () => {
    // sleep ignores INT forever (SIG_IGN throughout the detached tree), so
    // the kill script delivers INT, waits out its grace period, and
    // escalates to SIGKILL — reported as 130/SIGINT/escalated.
    const { source } = realTail("sleep 30");
    setTimeout(() => void source.kill("SIGINT"), 800);
    const t0 = Date.now();
    const events = await drain(source);
    expect(events.at(-1)).toMatchObject({
      escalated: true,
      exitCode: 130,
      signal: "SIGINT",
      type: "exit",
    });
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it("SIGQUIT on a running command exits 131", async () => {
    const { source } = realTail("sleep 30");
    setTimeout(() => void source.kill("SIGQUIT"), 800);
    const t0 = Date.now();
    const events = await drain(source);
    expect(events.at(-1)).toMatchObject({
      escalated: true,
      exitCode: 131,
      signal: "SIGQUIT",
      type: "exit",
    });
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it("SIGINT runs a command's own handler and reports its real exit", async () => {
    // node sigaction()s over the inherited SIG_IGN, so the real SIGINT
    // lands, the handler runs, and the run reports exit 7 — no escalation.
    const { source } = realTail(
      `node -e 'process.on("SIGINT", () => { console.log("INT_HANDLED"); process.exit(7) }); setInterval(() => {}, 1e9)'`
    );
    setTimeout(() => void source.kill("SIGINT"), 800);
    const t0 = Date.now();
    const events = await drain(source);
    const exit = events.at(-1);
    expect(exit).toMatchObject({
      exitCode: 7,
      signal: "SIGINT",
      type: "exit",
    });
    expect((exit as { escalated?: boolean }).escalated).toBeUndefined();
    expect(
      events.some((e) => e.type === "stdout" && e.data.includes("INT_HANDLED"))
    ).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 30_000);

  it("a kill issued before the command spawns never runs it (143)", async () => {
    // Delay the wrapper between its pid write and the pre-spawn check so the
    // kill lands while the command has not started. The pre-spawn checkpoint
    // must record 128+n without ever executing the user's command.
    const log: LogEntry[] = [];
    const slow = realSh(log);
    const transport: TailTransport = (cmd, opts, c) =>
      slow(
        classify(cmd) === "launch"
          ? cmd.replaceAll(
              "trap : TERM INT HUP",
              "sleep 0.4; trap : TERM INT HUP"
            )
          : cmd,
        opts,
        c
      );
    const streamer = createTailStreamer({
      provider: "test",
      streaming: { maxPollMs: 60, minPollMs: 20, tmpDir: scratch },
      transport,
    });
    const source = streamer.exec("echo NEVER_RAN; sleep 30", {}, ctx);
    await source.pid;
    const t0 = Date.now();
    await source.kill("SIGTERM");
    const events = await drain(source);
    expect(events.at(-1)).toMatchObject({
      exitCode: 143,
      signal: "SIGTERM",
      type: "exit",
    });
    expect(
      events.some((e) => e.type === "stdout" && e.data.includes("NEVER_RAN"))
    ).toBe(false);
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it("kill() immediately after spawn is never dropped (50x under CPU load)", async () => {
    // Each iteration kills as soon as spawn() resolves — squarely inside the
    // boot window this PR exists for. Concurrent CPU burners widen the races.
    const { streamer } = realStreamer();
    const burners = await Promise.all(
      Array.from({ length: 4 }, () =>
        streamer.spawn("while :; do :; done", {}, ctx)
      )
    );
    try {
      const results = await Promise.all(
        Array.from({ length: 50 }, async () => {
          const proc = await streamer.spawn("sleep 30", {}, ctx);
          await streamer.kill(proc.id, "SIGTERM", ctx);
          return drain(proc);
        })
      );
      for (const events of results) {
        expect(events.at(-1)).toMatchObject({
          exitCode: 143,
          signal: "SIGTERM",
          type: "exit",
        });
      }
    } finally {
      await Promise.all(
        burners.map((b) => streamer.kill(b.id, "SIGKILL", ctx).catch(() => {}))
      );
    }
  }, 120_000);

  it("rejects stop signals instead of hanging the run", async () => {
    const { streamer } = realStreamer();
    const proc = await streamer.spawn("sleep 30", {}, ctx);
    await expect(streamer.kill(proc.id, "SIGSTOP", ctx)).rejects.toMatchObject({
      code: "Validation",
    });
    await expect(streamer.kill(proc.id, "SIGTSTP", ctx)).rejects.toMatchObject({
      code: "Validation",
    });
    await expect(proc.kill("TTOU")).rejects.toMatchObject({
      code: "Validation",
    });
    await streamer.kill(proc.id, "SIGKILL", ctx);
    const events = await drain(proc);
    expect(events.at(-1)).toMatchObject({ signal: "SIGKILL", type: "exit" });
  }, 30_000);

  it("runs the user command verbatim through the nested checkpoint", async () => {
    // Single quotes, $, backticks and a newline must survive two levels of
    // sh -c quoting: the checkpoint child and the command shell it execs.
    const cmd =
      `echo "it's \\$HOME \\\`uname\\\`" # trailing comment\n` +
      "echo 'single'\\''quoted'\n" +
      "printf last";
    const result = await createExecHandle(realTail(cmd).source);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("it's $HOME `uname`\nsingle'quoted\nlast");
  }, 20_000);

  it("kill() after the process already exited resolves cleanly", async () => {
    const { streamer } = realStreamer();
    const proc = await streamer.spawn("echo done", {}, ctx);
    await createExecHandle(proc);
    await streamer.kill(proc.id, "SIGKILL", ctx);
    await streamer.kill(proc.id, "SIGTERM", ctx);
    // An unknown but well-formed run id is also a silent no-op.
    await streamer.kill(globalThis.crypto.randomUUID(), "SIGTERM", ctx);
  }, 20_000);

  it("spawns a background process that is polled only once consumed", async () => {
    const { log, streamer } = realStreamer();
    const proc = await streamer.spawn("echo bg; echo warn >&2", {}, ctx);
    expect(streamer.owns(proc.id)).toBe(true);
    await sleep(150);
    expect(log.some((e) => classify(e.cmd) === "poll")).toBe(false);
    const result = await createExecHandle(proc);
    expect(result.stdout.trim()).toBe("bg");
    expect(result.stderr.trim()).toBe("warn");
    expect(result.exitCode).toBe(0);
  }, 20_000);

  it("kills a spawned process by id", async () => {
    const { streamer } = realStreamer();
    const proc = await streamer.spawn("sleep 30", {}, ctx);
    await streamer.kill(proc.id, "SIGTERM", ctx);
    const result = await createExecHandle(proc);
    expect(result.exitCode).not.toBe(0);
  }, 20_000);

  it("uses the plain transport for stream: false and attached stdin", async () => {
    const { log, streamer } = realStreamer();
    const a = await createExecHandle(
      streamer.exec("echo plain", { stream: false }, ctx)
    );
    expect(a.stdout.trim()).toBe("plain");
    const b = await createExecHandle(
      streamer.exec("echo y", { stdin: "x" }, ctx)
    );
    expect(b.exitCode).toBe(0);
    expect(log.map((e) => classify(e.cmd))).toEqual(["user", "user"]);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Fixture 1b: generated scripts run under real shells via a harness script.
// The host /bin/sh always runs; busybox ash and dash run in Docker when the
// daemon is available.
// ---------------------------------------------------------------------------

const HARNESS_PATH = fileURLToPath(
  new URL("../../scripts/tail-kill-harness.sh", import.meta.url)
);

const HAS_DOCKER = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
})();

const REAL_GUESTS: { guest: "host" | string; name: string }[] = [
  { guest: "host", name: "/bin/sh" },
  ...(HAS_DOCKER
    ? [
        { guest: "alpine:3", name: "alpine:3 (busybox ash)" },
        { guest: "debian:bookworm-slim", name: "debian:bookworm-slim (dash)" },
      ]
    : []),
];

interface HarnessResult {
  rc: string;
  sig: string;
  /** "1" when the kill script escalated to SIGKILL after its grace period. */
  esc: string;
  /** Grace ticks (x100 ms) the kill script waited. "" when it never waited. */
  w: string;
  out: string;
  raw: string;
}

function runSync(cmd: string, args: string[], timeoutMs = 120_000) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      cmd,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new Error(`${cmd} failed: ${err.message}\n${stdout}\n${stderr}`)
          );
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

function parseHarness(stdout: string): HarnessResult {
  return {
    esc: /^ESC:(.*)$/m.exec(stdout)?.[1]?.trim() ?? "",
    out: stdout.split("OUT<<\n")[1]?.split(">>OUT")[0] ?? "",
    raw: stdout,
    rc: /^RC:(.*)$/m.exec(stdout)?.[1]?.trim() ?? "none",
    sig: /^SIG:(.*)$/m.exec(stdout)?.[1]?.trim() ?? "",
    w: /^W:(\d+)$/m.exec(stdout)?.[1] ?? "",
  };
}

const SIGNUM: Record<string, number> = {
  HUP: 1,
  INT: 2,
  KILL: 9,
  QUIT: 3,
  TERM: 15,
  USR1: 10,
  USR2: 12,
};

/**
 * A long-running program that installs a SIGINT handler, per guest. INT is
 * SIG_IGN throughout the detached tree and cannot be reset by a shell trap,
 * but a program that sigaction()s it gets the real signal. `rc` is the exit
 * status the handler leaves behind; `marker` proves the handler ran.
 */
const INT_HANDLERS: Record<
  string,
  { cmd: string; rc: string; marker: string }
> = {
  host: {
    cmd: `node -e 'process.on("SIGINT", () => { console.log("INT_HANDLED"); process.exit(7) }); setInterval(() => {}, 1e9)'`,
    marker: "INT_HANDLED",
    rc: "7",
  },
  "alpine:3": {
    cmd: "ping 127.0.0.1",
    marker: "ping statistics",
    rc: "0",
  },
  "debian:bookworm-slim": {
    cmd: `perl -e '$SIG{INT} = sub { print "INT_HANDLED\\n"; exit 7 }; while (1) { sleep 1 }'`,
    marker: "INT_HANDLED",
    rc: "7",
  },
};

/**
 * The exit status the streamer reports for a harness run. `gone` means the
 * wrapper died without an rc — either the requested signal was one the
 * detached tree ignores on entry (the kill script sent KILL instead), or a
 * signal landed before the wrapper installed its traps — and the streamer's
 * gone path reports `128+<marker>` for it. An rc file, when present, is the
 * real wait status.
 */
function effectiveRc(r: HarnessResult): string {
  return r.rc === "gone" ? String(128 + (SIGNUM[r.sig] ?? 15)) : r.rc;
}

/**
 * Render the real launch/kill scripts for a run dir, write them plus the
 * harness into a scratch dir, and run them under the guest's `sh`. `guest` is
 * "host" for the local /bin/sh or a Docker image name; generated paths always
 * use what the guest sees ($mount or /w).
 */
async function harness(
  guest: "host" | string,
  opts: {
    cmd: string;
    signal?: string;
    delay?: string;
    load?: number;
    bootDelaySec?: number;
  }
): Promise<HarnessResult> {
  const mount = mkdtempSync(join(tmpdir(), "sbox-harness-"));
  try {
    const root = guest === "host" ? mount : "/w";
    const tmpDir = `${root}/tmp`;
    const dir = `${tmpDir}/run`;
    let inner = buildTailInner(dir, opts.cmd);
    if (opts.bootDelaySec) {
      inner = inner.replace(
        "trap : TERM INT HUP",
        `sleep ${opts.bootDelaySec}; trap : TERM INT HUP`
      );
    }
    writeFileSync(
      join(mount, "launch.sh"),
      buildTailLaunch(tmpDir, dir, inner)
    );
    writeFileSync(
      join(mount, "kill.sh"),
      buildTailKill(dir, opts.signal ?? "TERM")
    );
    writeFileSync(join(mount, "harness.sh"), readFileSync(HARNESS_PATH));
    const delay = opts.delay ?? "0.5";
    const load = String(opts.load ?? 0);
    const stdout =
      guest === "host"
        ? await runSync("/bin/sh", [
            join(mount, "harness.sh"),
            join(mount, "launch.sh"),
            join(mount, "kill.sh"),
            dir,
            delay,
            load,
          ])
        : await runSync("docker", [
            "run",
            "--rm",
            "-v",
            `${mount}:/w`,
            "-w",
            "/w",
            guest,
            // The container runs as root (the generated scripts and a few
            // handlers, like busybox ping, need it), so everything it creates
            // in the bind mount is root-owned. Hand it back to the host user
            // before exiting, or the runner can neither scan nor delete it.
            "sh",
            "-c",
            'sh "$@"; rc=$?; chmod -R a+rwX /w 2>/dev/null; exit $rc',
            "harness",
            "/w/harness.sh",
            "/w/launch.sh",
            "/w/kill.sh",
            dir,
            delay,
            load,
          ]);
    return parseHarness(stdout);
  } finally {
    // Best effort: a leftover scratch dir must never fail a test.
    try {
      rmSync(mount, { force: true, recursive: true });
    } catch {
      // Root-owned leftovers from a container; the OS temp reaper gets them.
    }
  }
}

describe("tail kill semantics on real shells (harness)", () => {
  for (const { name, guest } of REAL_GUESTS) {
    describe(name, () => {
      it.each([
        { escalated: true, expectRc: "130", signal: "SIGINT" },
        { escalated: true, expectRc: "131", signal: "SIGQUIT" },
        { escalated: false, expectRc: "143", signal: "SIGTERM" },
      ])(
        "$signal on a running command exits $expectRc",
        async ({ signal, expectRc, escalated }) => {
          const r = await harness(guest, {
            cmd: "sleep 30",
            delay: "0.6",
            signal,
          });
          // `sleep` installs no handler: TERM kills it outright (real 143 in
          // rc). INT/QUIT are SIG_IGN throughout the detached tree (the `&`
          // launch and nohup) and can never be delivered, so the kill script
          // waits out its grace period and escalates to SIGKILL — the wrapper
          // dies without rc and the gone path reports 128+<marker>.
          expect(effectiveRc(r)).toBe(expectRc);
          expect(r.sig).toBe(signal.slice(3));
          expect(r.esc).toBe(escalated ? "1" : "0");
          // Escalation happens only after the grace window (~2 s = 20 ticks);
          // a deliverable signal ends the run within a few ticks.
          if (escalated) {
            expect(Number(r.w)).toBeGreaterThanOrEqual(15);
            expect(Number(r.w)).toBeLessThanOrEqual(25);
          } else {
            expect(Number(r.w)).toBeLessThan(10);
          }
        },
        90_000
      );

      it("SIGINT runs a program's own handler and reports its real exit", async () => {
        const handler = INT_HANDLERS[guest];
        if (!handler) {
          return;
        }
        const r = await harness(guest, {
          cmd: handler.cmd,
          delay: "0.6",
          signal: "SIGINT",
        });
        // The program sigaction()s over the inherited SIG_IGN, so the real
        // SIGINT lands: its handler runs, the run records that exit status,
        // and no escalation is needed (few grace ticks, no esc marker).
        expect(r.rc).toBe(handler.rc);
        expect(r.sig).toBe("INT");
        expect(r.esc).toBe("0");
        expect(Number(r.w)).toBeLessThan(15);
        expect(r.out).toContain(handler.marker);
      }, 90_000);

      it("a kill before spawn never runs the command (143)", async () => {
        const r = await harness(guest, {
          bootDelaySec: 0.6,
          cmd: "echo NEVER_RAN; sleep 30",
          delay: "0.1",
          signal: "SIGTERM",
        });
        expect(effectiveRc(r)).toBe("143");
        expect(r.sig).toBe("TERM");
        expect(r.out).not.toContain("NEVER_RAN");
      }, 90_000);

      it("kill right after launch is never dropped (10x under load)", async () => {
        for (let i = 0; i < 10; i++) {
          const r = await harness(guest, {
            cmd: "sleep 30",
            delay: "0",
            load: 2,
            signal: "SIGTERM",
          });
          expect(effectiveRc(r)).toBe("143");
          expect(r.sig).toBe("TERM");
        }
      }, 300_000);

      it("a kill after a natural exit is a harmless no-op", async () => {
        const r = await harness(guest, {
          cmd: "echo done",
          delay: "1",
          signal: "SIGTERM",
        });
        expect(r.rc).toBe("0");
        expect(r.sig).toBe("");
        expect(r.out).toContain("done");
      }, 90_000);
    });
  }
});

// ---------------------------------------------------------------------------
// Fixture 2: a scripted transport
// ---------------------------------------------------------------------------

interface Scripted {
  probe?: () => DriverExec;
  check?: () => DriverExec;
  launch?: () => DriverExec;
  poll?: (n: number) => DriverExec;
  kill?: () => DriverExec;
  mode?: "auto" | "tail" | "off";
  bootTimeoutMs?: number;
}

function scripted(o: Scripted = {}) {
  const log: LogEntry[] = [];
  let polls = 0;
  const transport: TailTransport = (cmd, opts, c) => {
    log.push({ cmd, ctx: c, opts });
    switch (classify(cmd)) {
      case "probe": {
        return (o.probe ?? (() => canned(`P:123\n${TAIL_OK}\n`)))();
      }
      case "check": {
        return (o.check ?? (() => canned(TAIL_OK)))();
      }
      case "launch": {
        return (o.launch ?? (() => canned(TAIL_OK)))();
      }
      case "poll": {
        polls += 1;
        return (o.poll ?? (() => canned(pollResp("", "", "0"))))(polls);
      }
      case "kill": {
        return (o.kill ?? (() => canned("")))();
      }
      case "user": {
        return canned("fell-back");
      }
      default: {
        return canned("");
      }
    }
  };
  const streamer = createTailStreamer({
    bootTimeoutMs: o.bootTimeoutMs ?? 5000,
    provider: "test",
    streaming: { maxPollMs: 2, minPollMs: 1, mode: o.mode },
    transport,
  });
  return { log, streamer };
}

/** How many times the user's command reached the transport. */
const userRuns = (log: LogEntry[]): number =>
  log.filter((e) => classify(e.cmd) === "user").length;
const phases = (log: LogEntry[]) => log.map((e) => classify(e.cmd));

describe("tail streaming fallback and failure taxonomy", () => {
  it("falls back to plain exec when the probe fails, running the command once", async () => {
    const { log, streamer } = scripted({ probe: () => canned(TAIL_FAIL) });
    const result = await createExecHandle(streamer.exec("USER", {}, ctx));
    expect(result.stdout).toBe("fell-back");
    expect(userRuns(log)).toBe(1);
    expect(phases(log)).not.toContain("launch");
  });

  it("falls back when the probe exec throws", async () => {
    const { log, streamer } = scripted({
      probe: () => thrower(new Error("transport down")),
    });
    const source = streamer.exec("USER", {}, ctx);
    expect((await createExecHandle(source)).stdout).toBe("fell-back");
    expect(await source.pid).toBe("transport-pid");
    expect(userRuns(log)).toBe(1);
  });

  it("falls back when the transport reaps detached processes", async () => {
    const { log, streamer } = scripted({ check: () => canned(TAIL_FAIL) });
    expect(
      (await createExecHandle(streamer.exec("USER", {}, ctx))).stdout
    ).toBe("fell-back");
    expect(userRuns(log)).toBe(1);
    expect(phases(log)).not.toContain("launch");
  });

  it("falls back on the pre-spawn launch sentinel, before the command could start", async () => {
    const { log, streamer } = scripted({ launch: () => canned(TAIL_FAIL) });
    expect(
      (await createExecHandle(streamer.exec("USER", {}, ctx))).stdout
    ).toBe("fell-back");
    expect(userRuns(log)).toBe(1);
    expect(phases(log)).not.toContain("poll");
  });

  it("NEVER re-runs the command when the launch exec throws", async () => {
    const { log, streamer } = scripted({
      launch: () => thrower(new Error("socket reset")),
    });
    const err = await createExecHandle(streamer.exec("USER", {}, ctx)).catch(
      (error: unknown) => error
    );
    expect(String(err)).toMatch(/unknown state/);
    expect((err as SandboxError).retryable).toBe(false);
    expect(userRuns(log)).toBe(0);
    await sleep(5);
    // Whatever might have started is stopped.
    expect(phases(log)).toContain("kill");
  });

  it("NEVER re-runs the command when the launch sentinel is missing", async () => {
    const { log, streamer } = scripted({ launch: () => canned("garbage") });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/no sentinel/);
    expect(userRuns(log)).toBe(0);
  });

  it("errors after repeated poll failures instead of falling back", async () => {
    const { log, streamer } = scripted({
      poll: () => thrower(new Error("poll boom")),
    });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/poll boom/);
    expect(userRuns(log)).toBe(0);
    expect(phases(log).filter((p) => p === "poll")).toHaveLength(3);
  });

  it("errors when the wrapper vanishes without writing an exit status", async () => {
    const { log, streamer } = scripted({
      poll: () => canned(pollResp("", "", "gone")),
    });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/without an exit status/);
    expect(userRuns(log)).toBe(0);
  });

  it("waits through the boot window instead of failing on a not-yet-written pid", async () => {
    const { streamer } = scripted({
      poll: (n) => {
        if (n <= 2) {
          return canned(pollResp("", "", "boot", "0"));
        }
        if (n === 3) {
          return canned(pollResp("up", "", "run"));
        }
        return canned(pollResp("", "", "0"));
      },
    });
    const result = await createExecHandle(streamer.exec("USER", {}, ctx));
    expect(result.stdout).toBe("up");
    expect(result.exitCode).toBe(0);
  });

  it("gives up if the wrapper never leaves the boot state", async () => {
    const { log, streamer } = scripted({
      bootTimeoutMs: 30,
      poll: () => canned(pollResp("", "", "boot", "0")),
    });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/failed to start/);
    expect(userRuns(log)).toBe(0);
  }, 20_000);

  it("treats an unparseable poll response as a failure, not an infinite loop", async () => {
    const { streamer } = scripted({
      poll: () => canned("this is not a valid poll response"),
    });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/unparseable/);
  }, 20_000);

  it("emits pending output before the exit event", async () => {
    const { streamer } = scripted({
      poll: (n) => {
        if (n === 1) {
          return canned(pollResp("hello ", "warn", "run"));
        }
        if (n === 2) {
          return canned(pollResp("world", "", "0"));
        }
        return canned(pollResp("", "", "0"));
      },
    });
    const events = await drain(streamer.exec("USER", {}, ctx));
    expect(events.at(-1)).toEqual({ exitCode: 0, type: "exit" });
    const result = await createExecHandle(fromEvents(events));
    expect(result.stdout).toBe("hello world");
    expect(result.stderr).toBe("warn");
  });

  it('in mode "tail", throws instead of falling back', async () => {
    const { log, streamer } = scripted({
      mode: "tail",
      probe: () => canned(TAIL_FAIL),
    });
    await expect(
      createExecHandle(streamer.exec("USER", {}, ctx))
    ).rejects.toThrow(/streaming mode "tail"/);
    expect(userRuns(log)).toBe(0);
  });

  it('in mode "off", always uses the plain transport and refuses spawn', async () => {
    const { log, streamer } = scripted({ mode: "off" });
    expect(
      (await createExecHandle(streamer.exec("USER", {}, ctx))).stdout
    ).toBe("fell-back");
    expect(phases(log)).toEqual(["user"]);
    await expect(streamer.spawn("USER", {}, ctx)).rejects.toMatchObject({
      code: "NotSupported",
    });
  });

  it("spawn never falls back to a blocking exec", async () => {
    const { log, streamer } = scripted({ probe: () => canned(TAIL_FAIL) });
    await expect(streamer.spawn("USER", {}, ctx)).rejects.toMatchObject({
      code: "NotSupported",
    });
    expect(userRuns(log)).toBe(0);
  });

  it("enforces timeoutMs: TERM, then a Timeout error", async () => {
    let killed = false;
    const { log, streamer } = scripted({
      kill: () => {
        killed = true;
        return canned("");
      },
      poll: () => canned(pollResp("", "", killed ? "gone" : "run")),
    });
    const err = await createExecHandle(
      streamer.exec("USER", { timeoutMs: 30 }, ctx)
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).code).toBe("Timeout");
    expect((err as SandboxError).timedOut).toBe(true);
    expect(log.find((e) => classify(e.cmd) === "kill")?.cmd).toContain(
      "kill -s TERM"
    );
  }, 20_000);

  it("aborts promptly, killing the command and cleaning up", async () => {
    const ac = new AbortController();
    const { log, streamer } = scripted({
      poll: () => canned(pollResp("", "", "run")),
    });
    setTimeout(() => ac.abort(), 20);
    const err = await createExecHandle(
      streamer.exec("USER", { signal: ac.signal }, ctx)
    ).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).aborted).toBe(true);
    await sleep(5);
    expect(phases(log)).toContain("kill");
    expect(phases(log)).toContain("cleanup");
    // Cleanup must not inherit the caller's (aborted) signal.
    const cleanup = log.find((e) => classify(e.cmd) === "cleanup");
    expect(cleanup?.ctx.signal).toBeUndefined();
  }, 20_000);

  it("probes once per streamer, not once per command", async () => {
    let polls = 0;
    const { log, streamer } = scripted({
      poll: () => {
        polls += 1;
        // Odd polls deliver bytes; even polls report the drain is complete.
        return canned(
          polls % 2 === 1 ? pollResp("x", "", "0") : pollResp("", "", "0")
        );
      },
    });
    await createExecHandle(streamer.exec("USER", {}, ctx));
    await createExecHandle(streamer.exec("USER", {}, ctx));
    expect(phases(log).filter((p) => p === "probe")).toHaveLength(1);
    expect(phases(log).filter((p) => p === "check")).toHaveLength(1);
  });

  it("forwards the run user to every plumbing exec", async () => {
    const { log, streamer } = scripted();
    await createExecHandle(streamer.exec("USER", { user: "dev" }, ctx));
    expect(log.length).toBeGreaterThan(2);
    for (const entry of log) {
      expect(entry.opts.user).toBe("dev");
    }
  });

  it("rejects kill() for ids it did not issue", async () => {
    const { streamer } = scripted();
    expect(streamer.owns("1234")).toBe(false);
    await expect(streamer.kill("1234", undefined, ctx)).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  it("kill() rejects with a SandboxError when the signal exec fails", async () => {
    const { streamer } = scripted({
      kill: () => thrower(new Error("transport down")),
    });
    const err = await streamer
      .kill(globalThis.crypto.randomUUID(), "SIGTERM", ctx)
      .catch((error: unknown) => error);
    expect(err).toBeInstanceOf(SandboxError);
    expect((err as SandboxError).code).toBe("Provider");
    expect(String(err)).toMatch(/failed|transport down/);
  });
});

// ---------------------------------------------------------------------------
// Templates + options
// ---------------------------------------------------------------------------

describe("tail streaming templates", () => {
  it("converts consumed byte offsets to 1-based tail offsets", () => {
    const script = buildTailPoll("/tmp/.sbox/run", 0, 12, 4096);
    expect(script).toContain("tail -c +1 ");
    expect(script).toContain("tail -c +13 ");
    expect(script).toContain("head -c 4096");
  });

  it("reads rc before draining, so a late exit cannot hide output", () => {
    const script = buildTailPoll("/tmp/.sbox/run", 0, 0, 8);
    expect(script.indexOf('if [ -f "$d/rc" ]')).toBeLessThan(
      script.indexOf("printf O:")
    );
  });

  it("quotes paths and only accepts signal names", () => {
    expect(buildTailKill("/tmp/it's", "SIGTERM")).toContain(`'/tmp/it'\\''s'`);
    expect(buildTailKill("/tmp/x", "kill")).toContain("kill -s KILL");
    expect(normalizeSignal(undefined)).toBe("TERM");
    expect(() => normalizeSignal("TERM; rm -rf /")).toThrow(/invalid signal/);
    expect(() => buildTailProbeCheck("1; true")).toThrow(/invalid pid/);
  });
});

describe("tail streaming options", () => {
  it("fills in defaults", () => {
    expect(resolveTailStreaming(undefined)).toEqual({
      maxChunkBytes: 262_144,
      maxPollMs: 1000,
      minPollMs: 150,
      mode: "auto",
      tmpDir: "/tmp/.sbox",
    });
    expect(resolveTailStreaming({ minPollMs: 2000 }).maxPollMs).toBe(2000);
    expect(resolveTailStreaming({ tmpDir: "/var/tmp/x/" }).tmpDir).toBe(
      "/var/tmp/x"
    );
  });

  it("rejects invalid polling options before building shell snippets", () => {
    expect(() => resolveTailStreaming({ maxChunkBytes: 0 })).toThrow(
      /maxChunkBytes/
    );
    expect(() =>
      resolveTailStreaming({ maxChunkBytes: Number.POSITIVE_INFINITY })
    ).toThrow(/maxChunkBytes/);
    expect(() => resolveTailStreaming({ minPollMs: 1.5 })).toThrow(/minPollMs/);
    expect(() =>
      resolveTailStreaming({ maxPollMs: 10, minPollMs: 20 })
    ).toThrow(/minPollMs/);
    expect(() =>
      resolveTailStreaming({ mode: "always" as unknown as "auto" })
    ).toThrow(/mode/);
    expect(() => resolveTailStreaming({ tmpDir: "relative" })).toThrow(
      /tmpDir/
    );
    expect(() =>
      createTailStreamer({
        streaming: { maxPollMs: -1 },
        transport: () => canned(""),
      })
    ).toThrow(/maxPollMs/);
  });
});
