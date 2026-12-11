import { describe, expect, it } from "vitest";

import {
  isLethalSignal,
  killSignal,
  killTreeScript,
  PROC_DIR,
  TRACKED_ARG0,
  trackedArgv,
  trackedScript,
} from "./proc-tree.js";

describe("proc-tree: tracked wrapper", () => {
  const script = trackedScript("abc");

  it("starts the command in its own session when setsid exists", () => {
    expect(script).toContain(
      `if command -v setsid >/dev/null 2>&1; then setsid sh -c "$1"`
    );
    expect(script).toContain(`else sh -c "$1"`);
  });

  it("keeps stdin for the backgrounded command (via fd 3)", () => {
    expect(script).toContain("exec 3<&0");
    expect(script).toContain('sh -c "$1" <&3 3<&- &');
  });

  it("records the command pid before the wrapper pid, and removes both", () => {
    const pg = script.indexOf(`echo $c > ${PROC_DIR}/abc.pg`);
    const own = script.indexOf(`echo $$ > ${PROC_DIR}/abc `);
    expect(pg).toBeGreaterThan(-1);
    expect(own).toBeGreaterThan(pg);
    expect(script).toContain("wait $c; rc=$?");
    expect(script).toContain(`rm -f ${PROC_DIR}/abc ${PROC_DIR}/abc.pg`);
    expect(script).toMatch(/exit \$rc$/);
  });

  it("passes the user command as $1, unquoted", () => {
    expect(trackedArgv("abc", "echo 'x'")).toEqual([
      "sh",
      "-c",
      script,
      TRACKED_ARG0,
      "echo 'x'",
    ]);
  });
});

describe("proc-tree: kill script", () => {
  it("signals the process group when the command leads one", () => {
    const s = killTreeScript("abc", { signal: "SIGTERM" });
    expect(s).toContain(`g=$(cat ${PROC_DIR}/abc.pg 2>/dev/null)`);
    expect(s).toContain('[ "$(pg "$g")" = "$g" ] && G=$g || G=');
    expect(s).toContain('kill -TERM -- "-$G"');
  });

  it("still walks /proc from the wrapper (fallback without setsid)", () => {
    const s = killTreeScript("abc");
    expect(s).toContain("^PPid:[[:space:]]*$1\\$");
    expect(s).toContain('top "$p"');
  });

  it("reads the wrapper pid file first (fakes key on the first `cat`)", () => {
    const s = killTreeScript("abc");
    expect(/cat (\S+) 2>/.exec(s)?.[1]).toBe(`${PROC_DIR}/abc`);
  });

  it("SIGKILL kills the wrapper and cleans up its files", () => {
    const s = killTreeScript("abc");
    expect(s).toContain('kill -KILL "$p"');
    expect(s).toContain(
      `rm -f ${PROC_DIR}/abc ${PROC_DIR}/abc.tty ${PROC_DIR}/abc.pg;`
    );
  });

  it("a non-lethal signal spares a tracked wrapper so it reports the real exit", () => {
    const s = killTreeScript("abc", { signal: "SIGTERM" });
    // Only an untracked recording (no .pg, e.g. a PTY shell) gets signalled.
    expect(s).toContain('[ -n "$g" ] || kill -TERM "$p"');
    expect(s).not.toContain("rm -f");
  });

  it("falls back to whole-second sleeps where `sleep 0.1` fails (BusyBox)", () => {
    const s = killTreeScript("abc", { waitMs: 3000 });
    expect(s).toContain("$i -lt 30");
    expect(s).toContain("sleep 0.1 2>/dev/null || { sleep 1; i=$((i+9)); }");
    expect(killTreeScript("abc")).not.toContain("sleep");
  });

  it("classifies lethal signals", () => {
    expect(isLethalSignal(undefined)).toBe(true);
    expect(isLethalSignal("SIGKILL")).toBe(true);
    expect(isLethalSignal("kill")).toBe(true);
    expect(isLethalSignal("9")).toBe(true);
    expect(isLethalSignal("SIGTERM")).toBe(false);
    expect(isLethalSignal("15")).toBe(false);
    expect(killSignal("sigint")).toBe("INT");
  });
});
