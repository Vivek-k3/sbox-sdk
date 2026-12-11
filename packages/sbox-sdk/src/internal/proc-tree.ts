/**
 * Process-tree tracking for providers whose own kill only signals the top
 * process. A command runs under a small `sh` wrapper that starts it in its own
 * session (`setsid`, when the image has it) and records two pids:
 * `PROC_DIR/<id>` (the wrapper) and `PROC_DIR/<id>.pg` (the command, which is
 * also its process group id under `setsid`). Killing signals the process group,
 * which catches children an intermediate shell detached (`sh -c "sleep 30 &"`,
 * reparented to PID 1), and walks `/proc` from the wrapper as a fallback for
 * images without `setsid` and for descendants that started their own session.
 * Needs `/proc`, `grep`, `cut` and `sed` (any normal Linux image).
 *
 * Everything here builds command STRINGS that run inside the sandbox.
 */
/** Where each tracked command records its wrapper shell's pid. */
export const PROC_DIR = "/tmp/.sbox-proc";

/** `$0` of the wrapper shell; fakes in tests look for it. */
export const TRACKED_ARG0 = "sbox-exec";

/**
 * The wrapper script: starts `$1` in a child shell (its own session when
 * `setsid` exists), records the child's pid then its own, waits, removes the
 * pid files and exits with the command's status. Pass the user command as `$1`
 * (`["sh", "-c", trackedScript(id), TRACKED_ARG0, cmd]`) so it is never
 * re-quoted.
 *
 * The child runs in the background so `$!` is known; a non-interactive shell
 * points a background job's stdin at /dev/null, so stdin goes through fd 3.
 * The wrapper's pid file is written last: once it exists, `.pg` does too.
 */
export function trackedScript(id: string): string {
  const pidFile = `${PROC_DIR}/${id}`;
  return [
    `mkdir -p ${PROC_DIR} 2>/dev/null && chmod 1777 ${PROC_DIR} 2>/dev/null`,
    "exec 3<&0",
    `if command -v setsid >/dev/null 2>&1; then setsid sh -c "$1" <&3 3<&- & else sh -c "$1" <&3 3<&- & fi`,
    "c=$!",
    "exec 3<&-",
    `echo $c > ${pidFile}.pg 2>/dev/null`,
    `echo $$ > ${pidFile} 2>/dev/null`,
    "wait $c",
    "rc=$?",
    `rm -f ${pidFile} ${pidFile}.pg`,
    "exit $rc",
  ].join("; ");
}

/** `sh -c` argv for a tracked command. */
export function trackedArgv(id: string, cmd: string): string[] {
  return ["sh", "-c", trackedScript(id), TRACKED_ARG0, cmd];
}

const SIGNALS = new Set([
  "HUP",
  "INT",
  "QUIT",
  "KILL",
  "TERM",
  "USR1",
  "USR2",
  "CONT",
  "STOP",
]);

/** `SIGTERM` / `term` / `15` → a `kill -<sig>` operand. Unknown names → `KILL`. */
export function killSignal(signal: string | undefined): string {
  if (signal === undefined) {
    return "KILL";
  }
  if (/^\d+$/.test(signal)) {
    return signal;
  }
  const name = signal.toUpperCase().replace(/^SIG/, "");
  return SIGNALS.has(name) ? name : "KILL";
}

export interface KillTreeOptions {
  /** Signal for every process in the tree. Default `KILL`. */
  signal?: string;
  /**
   * Wait up to this long for the pid file to appear. Use it when the command
   * may have been started a moment ago and its wrapper hasn't run yet.
   */
  waitMs?: number;
}

/** Whether `signal` (after {@link killSignal}) ends a process outright. */
export function isLethalSignal(signal: string | undefined): boolean {
  const s = killSignal(signal);
  return s === "KILL" || s === "9";
}

/**
 * Signal the tree recorded under `id`: descendants outside the command's
 * process group first (children before parents), then the group.
 *
 * The tracked wrapper (it has a `.pg` file) only gets lethal signals: with any
 * other signal it stays alive, waits for the command and reports its real exit
 * status, so a command that traps `SIGTERM` keeps running and a later `SIGKILL`
 * still finds it. Untracked recordings (a PTY's shell, no `.pg`) get every
 * signal.
 */
export function killTreeScript(id: string, opts: KillTreeOptions = {}): string {
  const pidFile = `${PROC_DIR}/${id}`;
  const signal = killSignal(opts.signal);
  const lethal = isLethalSignal(signal);
  const tries = Math.ceil((opts.waitMs ?? 0) / 100);
  // `sleep 0.1` fails on BusyBox builds without float sleep: fall back to
  // whole seconds and count them as ten ticks.
  const wait =
    tries > 0
      ? `i=0; while [ ! -s ${pidFile} ] && [ $i -lt ${tries} ]; do sleep 0.1 2>/dev/null || { sleep 1; i=$((i+9)); }; i=$((i+1)); done; `
      : "";
  // A SIGKILLed wrapper can't clean up after itself; any other signal leaves
  // the wrapper alive to remove its own files.
  const cleanup = lethal
    ? ` rm -f ${pidFile} ${pidFile}.tty ${pidFile}.pg;`
    : "";
  const kids = `grep -l "^PPid:[[:space:]]*$1\\$" /proc/[0-9]*/status 2>/dev/null | cut -d/ -f3`;
  // Process group of $1: the 3rd field after the `(comm)` in /proc/<pid>/stat.
  const pgrp = `sed 's/.*) //' /proc/$1/stat 2>/dev/null | cut -d' ' -f3`;
  return [
    `${wait}p=$(cat ${pidFile} 2>/dev/null)`,
    `g=$(cat ${pidFile}.pg 2>/dev/null)`,
    // Group kill only when the command really leads its own group (setsid ran).
    `pg(){ ${pgrp}; }`,
    `[ -n "$g" ] && [ "$(pg "$g")" = "$g" ] && G=$g || G=`,
    // Skip group members here: the group signal below reaches them once.
    `sg(){ [ -n "$G" ] && [ "$(pg "$1")" = "$G" ] || kill -${signal} "$1" 2>/dev/null; }`,
    `kt(){ for c in $(${kids}); do kt "$c"; done; sg "$1"; }`,
    `top(){ for c in $(${kids}); do kt "$c"; done; }`,
    `if [ -n "$p" ]; then top "$p"; [ -n "$G" ] && { kill -${signal} -- "-$G" 2>/dev/null || kill -${signal} "-$G" 2>/dev/null; }; ${
      lethal
        ? `kill -${signal} "$p" 2>/dev/null`
        : `[ -n "$g" ] || kill -${signal} "$p" 2>/dev/null`
    }; fi;${cleanup} true`,
  ].join("; ");
}
