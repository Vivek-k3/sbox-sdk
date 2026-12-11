/**
 * Process-tree tracking for providers whose own kill only signals the top
 * process. A command runs under a small `sh` wrapper that records its pid in
 * `PROC_DIR/<id>`; killing walks `/proc` from that pid and signals every
 * descendant before the wrapper itself. Needs `/proc`, `grep` and `cut` (any
 * normal Linux image).
 *
 * Everything here builds command STRINGS that run inside the sandbox.
 */
/** Where each tracked command records its wrapper shell's pid. */
export const PROC_DIR = "/tmp/.sbox-proc";

/** `$0` of the wrapper shell; fakes in tests look for it. */
export const TRACKED_ARG0 = "sbox-exec";

/**
 * The wrapper script: records `$$`, runs `$1` in a child shell, removes the pid
 * file and exits with the command's status. Pass the user command as `$1`
 * (`["sh", "-c", trackedScript(id), TRACKED_ARG0, cmd]`) so it is never
 * re-quoted.
 */
export function trackedScript(id: string): string {
  const pidFile = `${PROC_DIR}/${id}`;
  return `mkdir -p ${PROC_DIR} 2>/dev/null && chmod 1777 ${PROC_DIR} 2>/dev/null; echo $$ > ${pidFile} 2>/dev/null; sh -c "$1"; rc=$?; rm -f ${pidFile}; exit $rc`;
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

/** Signal the tree recorded under `id` (children first, then the wrapper). */
export function killTreeScript(id: string, opts: KillTreeOptions = {}): string {
  const pidFile = `${PROC_DIR}/${id}`;
  const signal = killSignal(opts.signal);
  const tries = Math.ceil((opts.waitMs ?? 0) / 100);
  const wait =
    tries > 0
      ? `i=0; while [ ! -s ${pidFile} ] && [ $i -lt ${tries} ]; do sleep 0.1; i=$((i+1)); done; `
      : "";
  // A SIGKILLed wrapper can't clean up after itself; any other signal may be
  // trapped, so the wrapper (still alive) keeps its pid file.
  const cleanup =
    signal === "KILL" || signal === "9"
      ? ` rm -f ${pidFile} ${pidFile}.tty;`
      : "";
  return `${wait}kt(){ for c in $(grep -l "^PPid:[[:space:]]*$1\\$" /proc/[0-9]*/status 2>/dev/null | cut -d/ -f3); do kt "$c"; done; kill -${signal} "$1" 2>/dev/null; }; p=$(cat ${pidFile} 2>/dev/null) && [ -n "$p" ] && kt "$p";${cleanup} true`;
}
