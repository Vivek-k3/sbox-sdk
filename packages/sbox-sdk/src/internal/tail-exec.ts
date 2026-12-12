/**
 * Tail-based live streaming for providers whose exec is fire-once: the command
 * runs to completion and the whole output arrives in one response. An adapter
 * opts in by wrapping its plain exec in `createTailStreamer`. The streamer runs
 * the user's command detached inside the sandbox (nohup + setsid) with stdout
 * and stderr redirected to files under `/tmp/.sbox/<run id>`, then polls those
 * files with short ordinary execs that return base64 deltas plus the wrapper's
 * pid and state. Output surfaces as it is produced, stderr stays separate,
 * `kill()` signals the real process group, and the command is no longer bound
 * by the transport's per-request timeout. The same machinery backs an emulated
 * `spawn()` (background processes) and `killProcess()`.
 *
 * SAFETY: the user's command must never run twice. Falling back to the plain
 * buffered exec is legal only BEFORE the command could have started: a failed
 * probe, or the launch script's pre-spawn failure sentinel. Every later failure
 * (a launch exec that throws, a missing sentinel, failed polls) errors the
 * handle instead. Commands are not assumed to be idempotent.
 *
 * Everything here builds command STRINGS that run inside the sandbox through
 * the adapter's transport. Web-standard only (no `node:` imports).
 */
import { base64ToBytes } from "./encoding.js";
import { NotSupportedError, SandboxError } from "./errors.js";
import { createExecHandle } from "./exec.js";
import { assertEnvKeys, shellQuote } from "./shell.js";
import { AsyncQueue } from "./stream.js";
import type {
  CallContext,
  DriverExec,
  DriverProcess,
  ExecOptions,
  OutputEvent,
} from "./types.js";

/**
 * - `auto` (default): stream through the sandbox; fall back to the plain
 *   buffered exec when the sandbox cannot host it (no POSIX tools, detached
 *   processes reaped by the transport, unwritable tmp dir).
 * - `tail`: like `auto`, but throw instead of falling back.
 * - `off`: always use the plain buffered exec (and no emulated `spawn`).
 */
export type TailStreamingMode = "auto" | "tail" | "off";

/** Adapter option for providers that stream by tailing in-sandbox files. */
export interface TailStreamingOptions {
  /** Defaults to `"auto"`. */
  mode?: TailStreamingMode;
  /** Poll interval floor, ms. Polls back off from here while idle. Default 150. */
  minPollMs?: number;
  /** Poll interval ceiling, ms. Default 1000. */
  maxPollMs?: number;
  /** Max bytes read per channel per poll. Default 262144 (256 KiB). */
  maxChunkBytes?: number;
  /** Root for per-run scratch dirs inside the sandbox. Default `/tmp/.sbox`. */
  tmpDir?: string;
}

export interface ResolvedTailStreaming {
  mode: TailStreamingMode;
  minPollMs: number;
  maxPollMs: number;
  maxChunkBytes: number;
  tmpDir: string;
}

export const TAIL_OK = "__sbox_tail_ok";
export const TAIL_FAIL = "__sbox_tail_fail";
/**
 * Printed by a kill script that found the wrapper launched but not yet
 * booted. The requested signal has already been recorded in the run's `sig`
 * file, so the wrapper itself will honor it at its post-spawn checkpoint even
 * if no retry ever lands.
 */
export const TAIL_BOOT = "__sbox_tail_boot";
export const DEFAULT_TMP_DIR = "/tmp/.sbox";

const DEFAULT_MIN_POLL_MS = 150;
const DEFAULT_MAX_POLL_MS = 1000;
const DEFAULT_MAX_CHUNK_BYTES = 262_144;
const BACKOFF_FACTOR = 1.5;

const PROBE_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 30_000;
const POLL_TIMEOUT_MS = 30_000;
const SIDECAR_TIMEOUT_MS = 15_000;

/** Consecutive failed polls tolerated before the handle errors. */
const MAX_POLL_FAILURES = 3;
/** Consecutive `R:gone` reads required before we believe the wrapper died. */
const GONE_CONFIRMATIONS = 2;
/** How long the wrapper may sit in `R:boot` before we give up on it. */
const DEFAULT_BOOT_TIMEOUT_MS = 10_000;
/** Grace between TERM and KILL when a timeout fires. */
const KILL_GRACE_MS = 2000;
/** Pause between kill attempts while the wrapper has not recorded its pid. */
const KILL_BOOT_RETRY_MS = 50;

const MODES = new Set<TailStreamingMode>(["auto", "tail", "off"]);
const OUT_RE = /^O:([A-Za-z0-9+/=]*)$/m;
const ERR_RE = /^E:([A-Za-z0-9+/=]*)$/m;
const PID_RE = /^P:(.*)$/m;
const KILLED_RE = /^K:([A-Z0-9+-]*)$/m;
const ESCALATED_RE = /^X:(.*)$/m;
const STATE_RE = /^R:(.*)$/m;
const RC_RE = /^-?\d+$/;
const NUM_RE = /^\d+$/;
const SIGNAL_RE = /^[A-Z][A-Z0-9+-]*$/;
const RUN_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Poll states the sandbox may report besides a numeric exit status. */
const VALID_STATES = new Set(["run", "boot", "gone"]);

const SIGNAL_NUMBERS: Record<string, number> = {
  HUP: 1,
  INT: 2,
  KILL: 9,
  QUIT: 3,
  TERM: 15,
  USR1: 10,
  USR2: 12,
};

/**
 * Signals that stop (suspend) the target instead of ending it. A kill()
 * asking for one is rejected: the wrapper's post-spawn checkpoint self-signals
 * its own pid, where a stop signal would suspend the checkpoint itself and
 * hang the run forever — and nothing would send the SIGCONT that wakes it.
 */
const STOP_SIGNALS = new Set(["STOP", "TSTP", "TTIN", "TTOU"]);

/** `SIGTERM`/`term`/undefined -> `TERM`. Rejects anything that is not a name. */
export function normalizeSignal(signal: string | undefined): string {
  if (!signal) {
    return "TERM";
  }
  const upper = signal.toUpperCase();
  const bare = upper.startsWith("SIG") ? upper.slice(3) : upper;
  if (!SIGNAL_RE.test(bare)) {
    throw new SandboxError(
      "Validation",
      `invalid signal name: ${JSON.stringify(signal)}`
    );
  }
  return bare;
}

/** Reject signals that would suspend the run rather than terminate it. */
export function assertTerminatingSignal(signal: string): void {
  if (STOP_SIGNALS.has(signal)) {
    throw new SandboxError(
      "Validation",
      `SIG${signal} is a stop signal and cannot be sent through kill(); ` +
        "the command would suspend forever"
    );
  }
}

function signalNumber(signal: string): number {
  return SIGNAL_NUMBERS[signal] ?? 15;
}

function positiveInteger(name: string, value: number | undefined) {
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new SandboxError(
      "Validation",
      `streaming.${name} must be a positive integer`
    );
  }
  return value;
}

/** Apply defaults and validate, before any shell snippet is built. */
export function resolveTailStreaming(
  options: TailStreamingOptions | undefined
): ResolvedTailStreaming {
  const mode = options?.mode ?? "auto";
  if (!MODES.has(mode)) {
    throw new SandboxError(
      "Validation",
      `streaming.mode must be "auto", "tail" or "off"`
    );
  }
  const minPollMs =
    positiveInteger("minPollMs", options?.minPollMs) ?? DEFAULT_MIN_POLL_MS;
  const maxPollMs =
    positiveInteger("maxPollMs", options?.maxPollMs) ??
    Math.max(DEFAULT_MAX_POLL_MS, minPollMs);
  if (minPollMs > maxPollMs) {
    throw new SandboxError(
      "Validation",
      "streaming.minPollMs must be less than or equal to streaming.maxPollMs"
    );
  }
  const maxChunkBytes =
    positiveInteger("maxChunkBytes", options?.maxChunkBytes) ??
    DEFAULT_MAX_CHUNK_BYTES;
  const tmpDir = options?.tmpDir ?? DEFAULT_TMP_DIR;
  if (!tmpDir.startsWith("/") || tmpDir.includes("\n")) {
    throw new SandboxError(
      "Validation",
      "streaming.tmpDir must be an absolute path"
    );
  }
  return {
    maxChunkBytes,
    maxPollMs,
    minPollMs,
    mode,
    tmpDir: tmpDir.replace(/\/+$/, "") || "/",
  };
}

// ---------------------------------------------------------------------------
// Shell templates (exported for tests)
// ---------------------------------------------------------------------------

export function shWrap(script: string): string {
  return `sh -c ${shellQuote(script)}`;
}

/** Start `cmd` (already shell code) detached: own session when `setsid` exists. */
function detach(cmd: string): string[] {
  return [
    "if command -v setsid >/dev/null 2>&1; then",
    `  nohup setsid ${cmd} >/dev/null 2>&1 </dev/null &`,
    "else",
    `  nohup ${cmd} >/dev/null 2>&1 </dev/null &`,
    "fi",
  ];
}

/**
 * Probe, step 1: the tools the scripts rely on exist and the tmp dir is
 * writable. Also starts a detached sleeper and prints its pid (`P:<pid>`), so
 * step 2 can check the transport does not reap detached processes when the
 * request ends.
 */
export function buildTailProbe(tmpDir: string): string {
  const qt = shellQuote(tmpDir);
  return [
    `if mkdir -p ${qt} 2>/dev/null && chmod 1777 ${qt} 2>/dev/null; [ -d ${qt} ] && [ -w ${qt} ] \\`,
    "   && command -v nohup >/dev/null 2>&1 \\",
    "   && printf abc | head -c 1 >/dev/null 2>&1 \\",
    "   && printf abc | tail -c +2 >/dev/null 2>&1 \\",
    "   && printf abc | base64 >/dev/null 2>&1 \\",
    "   && printf 'a\\nb' | tr -d '\\n' >/dev/null 2>&1",
    "then",
    ...detach("sleep 30").map((l) => `  ${l}`),
    `  echo "P:$!"; echo ${TAIL_OK}`,
    `else echo ${TAIL_FAIL}; fi`,
  ].join("\n");
}

/** Probe, step 2: the sleeper from step 1 is still alive (then stop it). */
export function buildTailProbeCheck(pid: string): string {
  if (!NUM_RE.test(pid)) {
    throw new SandboxError("Validation", `invalid pid: ${JSON.stringify(pid)}`);
  }
  return [
    `if kill -0 ${pid} 2>/dev/null; then kill ${pid} 2>/dev/null; echo ${TAIL_OK}`,
    `else echo ${TAIL_FAIL}; fi`,
  ].join("\n");
}

/**
 * The detached wrapper: records its pid, runs the user's command with output
 * appended to the run files, then records the exit status. The wrapper traps
 * TERM/INT/HUP with a no-op so a group-wide signal still lets it write `rc`
 * once the command exits; the command itself gets default handlers back.
 *
 * Kill safety: a kill script records the requested signal in `sig` BEFORE it
 * signals the group, and a signal sent to the group only reaches processes
 * already in it. The `sig` marker is therefore checked twice — once by the
 * wrapper before spawning the command (kill while booting: never run the
 * command at all) and once inside the spawned child right before it execs
 * (kill that signalled while the group held only the wrapper). Since the
 * marker write precedes the signal and the checkpoint follows the spawn, a
 * request is either seen in `sig` or signalled to a group that already
 * contains the child — a kill can never be dropped.
 *
 * The command must run as a FOREGROUND child, not `&`: a non-interactive
 * shell starts async jobs with SIGINT/SIGQUIT forced to SIG_IGN, and the
 * child would exit 0 instead of dying. Foreground keeps real dispositions
 * for every signal the tree can deliver, so `$?` reports the true 128+n.
 * On a checkpoint hit the child first self-signals the recorded name — a
 * deliverable signal then kills it and `$?` is the real status — and for
 * one the tree cannot deliver (INT/QUIT/HUP are ignored throughout: `&`
 * and `nohup` mark them SIG_IGN at the root) it kills the wrapper instead;
 * the marker then lets the gone path report the run as 128+n with the
 * requested signal. The child exits either way: a marker hit never runs
 * the command.
 */
export function buildTailInner(dir: string, userCmd: string): string {
  const qd = shellQuote(dir);
  const checkpoint = [
    `d=${qd}`,
    's=$(cat "$d/sig" 2>/dev/null)',
    '[ -n "$s" ] && { kill -s "$s" $$ 2>/dev/null; kill -KILL "$PPID" 2>/dev/null; exit; }',
    `exec sh -c ${shellQuote(userCmd)}`,
  ].join("; ");
  return [
    `d=${qd}`,
    "trap : TERM INT HUP",
    'printf %s $$ > "$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid"',
    's=$(cat "$d/sig" 2>/dev/null)',
    'if [ -n "$s" ]; then',
    '  case "$s" in HUP) n=1;; INT) n=2;; QUIT) n=3;; KILL) n=9;; USR1) n=10;; USR2) n=12;; *) n=15;; esac',
    '  printf %s $((128 + n)) > "$d/rc.tmp" && mv "$d/rc.tmp" "$d/rc"; exit 0',
    "fi",
    `sh -c ${shellQuote(checkpoint)} </dev/null >>"$d/out" 2>>"$d/err"`,
    'printf %s $? > "$d/rc.tmp" && mv "$d/rc.tmp" "$d/rc"',
  ].join("\n");
}

/**
 * Create the run dir and start the wrapper detached. Prints `TAIL_FAIL` (and
 * starts nothing) when the run dir cannot be created, else `TAIL_OK` after the
 * wrapper has been started.
 */
export function buildTailLaunch(
  tmpDir: string,
  dir: string,
  innerScript: string
): string {
  return [
    "umask 077",
    `t=${shellQuote(tmpDir)}; d=${shellQuote(dir)}`,
    'mkdir -p "$t" 2>/dev/null; chmod 1777 "$t" 2>/dev/null',
    'if ! mkdir "$d" 2>/dev/null || ! : > "$d/out" 2>/dev/null || ! : > "$d/err" 2>/dev/null || ! printf 0 > "$d/pid" 2>/dev/null; then',
    `  echo ${TAIL_FAIL}; exit 0`,
    "fi",
    ...detach(`sh -c ${shellQuote(innerScript)}`),
    `echo ${TAIL_OK}`,
  ].join("\n");
}

/**
 * One poll: the bytes written since the given offsets (at most `cap` per
 * channel, base64), the wrapper pid, the last signal sent by a kill script (so
 * a kill from another handle is still reported as one), whether a kill had to
 * escalate to SIGKILL (`esc`, reported as `X:`), and the state: a numeric
 * exit status, `boot` (pid not written yet), `run`, or `gone` (wrapper died
 * without `rc`). `rc` is read BEFORE the output so a late exit can never
 * hide output.
 */
export function buildTailPoll(
  dir: string,
  outOff: number,
  errOff: number,
  cap: number
): string {
  return [
    `d=${shellQuote(dir)}`,
    'if [ -f "$d/rc" ]; then r=$(cat "$d/rc"); else r=; fi',
    "printf O:",
    `tail -c +${outOff + 1} "$d/out" 2>/dev/null | head -c ${cap} | base64 | tr -d '\\n'`,
    "printf '\\nE:'",
    `tail -c +${errOff + 1} "$d/err" 2>/dev/null | head -c ${cap} | base64 | tr -d '\\n'`,
    "printf '\\n'",
    'p=$(cat "$d/pid" 2>/dev/null) || p=',
    `printf 'P:%s\\n' "$p"`,
    `printf 'K:%s\\n' "$(cat "$d/sig" 2>/dev/null)"`,
    `printf 'X:%s\\n' "$(cat "$d/esc" 2>/dev/null)"`,
    `if [ -n "$r" ]; then printf 'R:%s\\n' "$r"`,
    'elif [ -z "$p" ] || [ "$p" = 0 ]; then echo R:boot',
    'elif kill -0 "$p" 2>/dev/null; then echo R:run',
    "else echo R:gone",
    "fi",
  ].join("\n");
}

/**
 * Signal the wrapper's process group (it leads its own session under setsid);
 * without a group, walk the process tree children-first. The requested
 * signal is recorded in `sig` FIRST, before anyone is signalled: a wrapper
 * still in its boot window (pid `0`, or a group signal that could only have
 * reached the wrapper itself) then honors the request at its own checkpoints
 * in `buildTailInner`. Ordering guarantees delivery — the marker write
 * happens before the signal, and the post-spawn checkpoint happens inside
 * the spawned child. When `rc` already exists the run is over; the marker is
 * left alone so polls keep reporting the signal that actually killed it, and
 * the signalling below is a harmless no-op. A run whose wrapper has not
 * recorded its pid yet (the launcher pre-writes `0`) prints `TAIL_BOOT`, and
 * the caller retries (see `sendKill`). Unknown or finished runs are a silent
 * no-op. Stop signals (SIGSTOP, SIGTSTP, SIGTTIN, SIGTTOU) are rejected: a
 * stop delivered at the checkpoint would suspend the run forever.
 *
 * Request-then-escalate: the requested signal is sent to the group FIRST —
 * a program that installs its own handler (e.g. node `process.on("SIGINT")`)
 * receives the real signal and its real exit status lands in `rc`. Then the
 * script polls `rc` for KILL_GRACE_MS and, when the run is still alive,
 * escalates to SIGKILL, recording that in `esc`. Escalation is what makes
 * SIGINT/SIGQUIT/SIGHUP work at all here: the detached tree is rooted in
 * `&` and `nohup`, which mark those signals SIG_IGN for every descendant,
 * and an ignored-on-entry disposition can never be reset in any shell — a
 * plain `sleep` ignores INT forever. The wrapper then dies without `rc`,
 * and the gone path reports the run as `128+<the recorded signal>`,
 * `signal: SIG<requested>`, `escalated: true`. `W:<ticks>` reports how
 * many 100 ms grace ticks the script waited (for tests and debugging).
 */
export function buildTailKill(dir: string, signal: string): string {
  const s = normalizeSignal(signal);
  assertTerminatingSignal(s);
  const graceTicks = Math.ceil(KILL_GRACE_MS / 100);
  return [
    `d=${shellQuote(dir)}; p=$(cat "$d/pid" 2>/dev/null)`,
    `[ -f "$d/rc" ] || printf %s ${s} > "$d/sig" 2>/dev/null`,
    `case "$p" in 0) echo ${TAIL_BOOT}; exit 0;; ""|*[!0-9]*) exit 0;; esac`,
    `k(){ for c in $(cat /proc/$1/task/*/children 2>/dev/null || pgrep -P "$1" 2>/dev/null); do k "$c" "$2"; done; kill -s "$2" "$1" 2>/dev/null; }`,
    `kill -s ${s} -- "-$p" 2>/dev/null || k "$p" ${s}`,
    "i=0",
    `while [ "$i" -lt ${graceTicks} ] && [ ! -f "$d/rc" ] && kill -0 "$p" 2>/dev/null; do i=$((i + 1)); sleep 0.1; done`,
    `printf 'W:%s\\n' "$i"`,
    'if [ ! -f "$d/rc" ] && kill -0 "$p" 2>/dev/null; then',
    '  printf 1 > "$d/esc.tmp" 2>/dev/null && mv "$d/esc.tmp" "$d/esc" 2>/dev/null',
    `  kill -KILL -- "-$p" 2>/dev/null || k "$p" KILL`,
    "fi",
    "true",
  ].join("\n");
}

export function buildTailCleanup(dir: string): string {
  return `rm -rf ${shellQuote(dir)}`;
}

/** Fold cwd/env into the command for transports that do not take them. */
export function bakeCwdEnv(cmd: string, opts: ExecOptions): string {
  assertEnvKeys(opts.env);
  const prefix: string[] = [];
  if (opts.cwd) {
    prefix.push(`cd ${shellQuote(opts.cwd)}`);
  }
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    prefix.push(`export ${k}=${shellQuote(v)}`);
  }
  return prefix.length === 0 ? cmd : `${prefix.join(" && ")} && { ${cmd}\n}`;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/**
 * A buffered exec the streamer builds on (usually the adapter's own `exec`).
 * Plumbing calls get no cwd/env/stdin and a `ctx` without the caller's signal.
 */
export type TailTransport = (
  cmd: string,
  opts: ExecOptions,
  ctx: CallContext
) => DriverExec;

export interface TailStreamerConfig {
  /** The adapter's plain exec: plumbing for probes/polls, and the fallback. */
  transport: TailTransport;
  streaming?: TailStreamingOptions;
  /** Provider name for errors. */
  provider?: string;
  /** How long a launched wrapper may take to record its pid. Default 10 s. */
  bootTimeoutMs?: number;
}

export interface TailStreamer {
  readonly options: ResolvedTailStreaming;
  /**
   * Run `cmd`, streaming through the sandbox when possible. Uses the plain
   * transport directly when the mode is `off`, the call passes
   * `stream: false`, or stdin is attached.
   */
  exec(cmd: string, opts: ExecOptions, ctx: CallContext): DriverExec;
  /** Start `cmd` in the background. Resolves once it has been launched. */
  spawn(
    cmd: string,
    opts: ExecOptions,
    ctx: CallContext
  ): Promise<DriverProcess>;
  /** Whether `id` has the shape of a run id (an `exec` pid or a `spawn` id). */
  owns(id: string): boolean;
  /** Signal a run by id (see `owns`). Unknown or finished runs are a no-op. */
  kill(id: string, signal: string | undefined, ctx: CallContext): Promise<void>;
}

interface PollReading {
  out: Uint8Array;
  err: Uint8Array;
  pid: string;
  /** Last signal any kill script sent this run ("" when none). */
  killed: string;
  /** A kill script escalated to SIGKILL after the grace period. */
  escalated: boolean;
  state: string;
}

interface Shared {
  cfg: TailStreamerConfig;
  opts: ResolvedTailStreaming;
  probe?: Promise<boolean>;
  bootTimeoutMs: number;
}

/** Sleep `ms`, ending early when `signal` aborts. */
async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  const held: { id?: ReturnType<typeof setTimeout>; onAbort?: () => void } = {};
  const timer = new Promise<void>((resolve) => {
    held.id = setTimeout(resolve, ms);
  });
  const aborted = new Promise<void>((resolve) => {
    held.onAbort = () => resolve();
    signal?.addEventListener("abort", held.onAbort, { once: true });
  });
  try {
    await Promise.race([timer, aborted]);
  } finally {
    clearTimeout(held.id);
    if (held.onAbort) {
      signal?.removeEventListener("abort", held.onAbort);
    }
  }
}

/** Run a plumbing command to completion through the transport. */
function runPlumbing(
  shared: Shared,
  ctx: CallContext,
  script: string,
  timeoutMs: number,
  base: ExecOptions,
  signal?: AbortSignal
) {
  return createExecHandle(
    shared.cfg.transport(
      shWrap(script),
      {
        timeoutMs,
        ...(base.user ? { user: base.user } : {}),
        ...(signal ? { signal } : {}),
      },
      // Never the caller's signal: cleanup must still run after an abort.
      { ...ctx, signal }
    )
  );
}

/**
 * Signal a run. `pid` (and so a run id) is handed out as soon as the launch
 * exec returns, which can be before the detached wrapper has recorded its own
 * pid; a group signal sent in that window would reach nobody. The kill
 * script already persists the request in the run's `sig` file, so the
 * wrapper's own checkpoints make the kill durable even if these retries run
 * out; retrying just delivers the signal sooner once the wrapper is up. The
 * loop ends on the first non-boot answer, when `stop()` says the run is
 * over, or when the boot budget is spent.
 */
async function sendKill(
  shared: Shared,
  ctx: CallContext,
  dir: string,
  signal: string,
  base: ExecOptions,
  stop: () => boolean = () => false
): Promise<void> {
  const script = buildTailKill(dir, signal);
  const deadline = Date.now() + shared.bootTimeoutMs;
  for (;;) {
    const { stdout } = await runPlumbing(
      shared,
      ctx,
      script,
      SIDECAR_TIMEOUT_MS,
      base
    );
    if (!stdout.includes(TAIL_BOOT) || stop() || Date.now() > deadline) {
      return;
    }
    await delay(KILL_BOOT_RETRY_MS);
  }
}

/** Probe once per streamer (= per sandbox handle); never throws. */
function probe(
  shared: Shared,
  ctx: CallContext,
  base: ExecOptions
): Promise<boolean> {
  shared.probe ??= (async () => {
    try {
      const first = await runPlumbing(
        shared,
        ctx,
        buildTailProbe(shared.opts.tmpDir),
        PROBE_TIMEOUT_MS,
        base
      );
      const pid = (PID_RE.exec(first.stdout)?.[1] ?? "").trim();
      if (!first.stdout.includes(TAIL_OK) || !NUM_RE.test(pid)) {
        return false;
      }
      const second = await runPlumbing(
        shared,
        ctx,
        buildTailProbeCheck(pid),
        PROBE_TIMEOUT_MS,
        base
      );
      return second.stdout.includes(TAIL_OK);
    } catch {
      return false;
    }
  })();
  return shared.probe;
}

class TailRun implements DriverProcess {
  readonly id: string;
  readonly pid: Promise<string>;
  readonly #shared: Shared;
  readonly #cmd: string;
  readonly #opts: ExecOptions;
  readonly #ctx: CallContext;
  readonly #background: boolean;
  readonly #dir: string;
  readonly #queue = new AsyncQueue<OutputEvent>();
  readonly #outDecoder = new TextDecoder();
  readonly #errDecoder = new TextDecoder();
  #outOff = 0;
  #errOff = 0;
  #resolvePid!: (v: string) => void;
  #rejectPid!: (e: unknown) => void;
  #pidSettled = false;
  #startPolling!: () => void;
  readonly #pollingRequested: Promise<void>;
  #killSignal: string | undefined;
  #escalated = false;
  #launched = false;
  #timedOut = false;
  #settled = false;
  #fallback: DriverExec | undefined;

  constructor(
    shared: Shared,
    cmd: string,
    opts: ExecOptions,
    ctx: CallContext,
    background: boolean
  ) {
    this.#shared = shared;
    this.#cmd = cmd;
    this.#opts = opts;
    this.#ctx = ctx;
    this.#background = background;
    this.id = globalThis.crypto.randomUUID();
    this.#dir = `${shared.opts.tmpDir}/${this.id}`;
    this.pid = new Promise<string>((resolve, reject) => {
      this.#resolvePid = resolve;
      this.#rejectPid = reject;
    });
    // A failed start may settle pid before anyone reads it.
    this.pid.catch(() => {});
    this.#pollingRequested = new Promise<void>((resolve) => {
      this.#startPolling = resolve;
    });
    // Exec polls straight away. A background process is polled only once
    // someone consumes it (or a timeout/abort must be enforced), so an
    // unobserved server does not cost one exec per second forever.
    if (!background || opts.timeoutMs || opts.signal) {
      this.#startPolling();
    }
    // Eager, like every adapter's exec.
    void this.#drive();
  }

  get #strict(): boolean {
    return this.#background || this.#shared.opts.mode === "tail";
  }

  [Symbol.asyncIterator](): AsyncIterator<OutputEvent> {
    this.#startPolling();
    return this.#queue.iterator();
  }

  async kill(signal?: string): Promise<void> {
    if (this.#fallback) {
      await this.#fallback.kill(signal);
      return;
    }
    const sig = normalizeSignal(signal);
    assertTerminatingSignal(sig);
    this.#killSignal = sig;
    if (this.#launched && !this.#settled) {
      await this.#kill(sig);
    }
  }

  /** Signal the wrapper, waiting out its boot; failures never surface. */
  async #kill(signal: string): Promise<void> {
    try {
      await sendKill(
        this.#shared,
        this.#ctx,
        this.#dir,
        signal,
        this.#opts,
        () => this.#settled
      );
    } catch {
      // Sidecars must not mask the real outcome.
    }
  }

  async #sidecar(script: string): Promise<void> {
    try {
      await runPlumbing(
        this.#shared,
        this.#ctx,
        script,
        SIDECAR_TIMEOUT_MS,
        this.#opts
      );
    } catch {
      // Sidecars must not mask the real outcome.
    }
  }

  #error(
    code: "Provider" | "Timeout",
    message: string,
    extra: { aborted?: boolean; cause?: unknown; timedOut?: boolean } = {}
  ): SandboxError {
    return new SandboxError(code, message, {
      provider: this.#shared.cfg.provider,
      // Past launch the command may be running: never invite a blind retry.
      retryable: false,
      ...extra,
    });
  }

  #abortError(cause?: unknown): SandboxError {
    return this.#error("Timeout", "command aborted", {
      aborted: true,
      cause,
      timedOut: false,
    });
  }

  async #drive(): Promise<void> {
    try {
      const { signal } = this.#opts;
      if (signal?.aborted) {
        this.#fail(this.#abortError(signal.reason));
        return;
      }
      if (!(await probe(this.#shared, this.#ctx, this.#opts))) {
        await this.#bail("the sandbox cannot host detached processes");
        return;
      }
      if (signal?.aborted) {
        this.#fail(this.#abortError(signal.reason));
        return;
      }
      if (!(await this.#launch())) {
        await this.#bail("the in-sandbox run directory could not be created");
        return;
      }
      this.#launched = true;
      this.#setPid(this.id);
      if (this.#killSignal) {
        await this.#kill(this.#killSignal);
      }
      await this.#pollingRequested;
      await this.#pollLoop();
    } catch (error) {
      this.#fail(error);
    }
  }

  /** Pre-spawn only: the command has not started, so the fallback is safe. */
  async #bail(reason: string): Promise<void> {
    if (this.#strict) {
      const err = this.#background
        ? new NotSupportedError(
            this.#shared.cfg.provider ?? "unknown",
            `commands.spawn (${reason})`
          )
        : new SandboxError(
            "Provider",
            `streaming mode "tail" was requested but ${reason}`,
            { provider: this.#shared.cfg.provider, retryable: false }
          );
      this.#fail(err);
      return;
    }
    const source = this.#shared.cfg.transport(this.#cmd, this.#opts, this.#ctx);
    this.#fallback = source;
    source.pid
      .then((p) => this.#setPid(p))
      .catch((error: unknown) => this.#setPid(undefined, error));
    if (this.#killSignal) {
      source.kill(this.#killSignal).catch(() => {});
    }
    try {
      for await (const ev of source) {
        this.#queue.push(ev);
      }
      this.#settled = true;
      this.#queue.close();
    } catch (error) {
      this.#settled = true;
      this.#queue.fail(error);
    }
  }

  /** `true` once started, `false` on the pre-spawn sentinel; throws otherwise. */
  async #launch(): Promise<boolean> {
    const { signal } = this.#opts;
    const script = buildTailLaunch(
      this.#shared.opts.tmpDir,
      this.#dir,
      buildTailInner(this.#dir, bakeCwdEnv(this.#cmd, this.#opts))
    );
    let stdout: string;
    try {
      ({ stdout } = await runPlumbing(
        this.#shared,
        this.#ctx,
        script,
        LAUNCH_TIMEOUT_MS,
        this.#opts,
        signal
      ));
    } catch (error) {
      // The wrapper may or may not have started: re-running is unacceptable.
      // Best-effort stop of whatever did start.
      void this.#kill("KILL");
      if (signal?.aborted) {
        throw this.#abortError(error);
      }
      throw this.#error(
        "Provider",
        "streaming launch failed in an unknown state; refusing to re-run the command",
        { cause: error }
      );
    }
    if (stdout.includes(TAIL_FAIL)) {
      return false;
    }
    if (stdout.includes(TAIL_OK)) {
      return true;
    }
    throw this.#error(
      "Provider",
      "streaming launch produced no sentinel; refusing to re-run the command"
    );
  }

  async #poll(): Promise<PollReading> {
    const res = await runPlumbing(
      this.#shared,
      this.#ctx,
      buildTailPoll(
        this.#dir,
        this.#outOff,
        this.#errOff,
        this.#shared.opts.maxChunkBytes
      ),
      POLL_TIMEOUT_MS,
      this.#opts,
      this.#opts.signal
    );
    const { stdout } = res;
    const outM = OUT_RE.exec(stdout);
    const errM = ERR_RE.exec(stdout);
    const state = (STATE_RE.exec(stdout)?.[1] ?? "").trim();
    if (!(outM && errM) || !(RC_RE.test(state) || VALID_STATES.has(state))) {
      throw this.#error("Provider", "unparseable streaming poll response");
    }
    return {
      err: base64ToBytes(errM[1] ?? ""),
      escalated: (ESCALATED_RE.exec(stdout)?.[1] ?? "").trim() !== "",
      killed: KILLED_RE.exec(stdout)?.[1] ?? "",
      out: base64ToBytes(outM[1] ?? ""),
      pid: (PID_RE.exec(stdout)?.[1] ?? "").trim(),
      state,
    };
  }

  async #pollLoop(): Promise<void> {
    const { signal, timeoutMs } = this.#opts;
    const { minPollMs, maxPollMs, maxChunkBytes } = this.#shared.opts;
    const deadline = timeoutMs
      ? Date.now() + timeoutMs
      : Number.POSITIVE_INFINITY;
    const bootDeadline = Date.now() + this.#shared.bootTimeoutMs;
    let hardKillAt = Number.POSITIVE_INFINITY;
    let wait = minPollMs;
    let failures = 0;
    let gone = 0;
    let booted = false;

    for (;;) {
      if (signal?.aborted) {
        this.#killSignal ??= "TERM";
        await this.#kill("TERM");
        this.#fail(this.#abortError(signal.reason));
        return;
      }
      if (!this.#timedOut && Date.now() > deadline) {
        this.#timedOut = true;
        this.#killSignal = "TERM";
        hardKillAt = Date.now() + KILL_GRACE_MS;
        await this.#kill("TERM");
      } else if (this.#timedOut && Date.now() > hardKillAt) {
        hardKillAt = Number.POSITIVE_INFINITY;
        this.#killSignal = "KILL";
        await this.#kill("KILL");
      }

      let reading: PollReading;
      try {
        reading = await this.#poll();
        failures = 0;
      } catch (error) {
        failures += 1;
        if (failures >= MAX_POLL_FAILURES) {
          // Leave nothing running that nobody can observe any more.
          await this.#kill("KILL");
          this.#fail(error);
          return;
        }
        await delay(wait, signal);
        continue;
      }

      if (reading.killed && !this.#killSignal) {
        this.#killSignal = reading.killed;
      }
      if (reading.escalated) {
        this.#escalated = true;
      }
      const got = this.#emit(reading);
      const clipped =
        reading.out.length >= maxChunkBytes ||
        reading.err.length >= maxChunkBytes;
      const rc = RC_RE.test(reading.state) ? Number(reading.state) : undefined;
      if (
        got > 0 ||
        rc !== undefined ||
        reading.state === "run" ||
        (reading.pid !== "" && reading.pid !== "0")
      ) {
        booted = true;
      }

      if (rc !== undefined) {
        // Keep draining until a poll returns nothing new.
        if (got > 0) {
          continue;
        }
        await this.#finish(rc);
        return;
      }

      if (got > 0) {
        gone = 0;
        wait = minPollMs;
      } else if (reading.state === "gone") {
        gone += 1;
        if (gone >= GONE_CONFIRMATIONS) {
          await this.#finishGone();
          return;
        }
      } else {
        gone = 0;
        if (!booted && Date.now() > bootDeadline) {
          await this.#kill("KILL");
          this.#fail(
            this.#error(
              "Provider",
              "streaming wrapper failed to start inside the sandbox"
            )
          );
          return;
        }
      }

      if (clipped) {
        continue;
      }
      await delay(wait, signal);
      if (got === 0) {
        wait = Math.min(maxPollMs, Math.ceil(wait * BACKOFF_FACTOR));
      }
    }
  }

  /** Decode a poll's bytes into events. Returns the raw byte count. */
  #emit(reading: PollReading): number {
    if (reading.out.length > 0) {
      this.#outOff += reading.out.length;
      const data = this.#outDecoder.decode(reading.out, { stream: true });
      if (data) {
        this.#queue.push({ data, type: "stdout" });
      }
    }
    if (reading.err.length > 0) {
      this.#errOff += reading.err.length;
      const data = this.#errDecoder.decode(reading.err, { stream: true });
      if (data) {
        this.#queue.push({ data, type: "stderr" });
      }
    }
    return reading.out.length + reading.err.length;
  }

  async #finish(exitCode: number): Promise<void> {
    if (this.#timedOut) {
      this.#fail(
        this.#error(
          "Timeout",
          `command timed out after ${this.#opts.timeoutMs}ms`,
          { timedOut: true }
        )
      );
      return;
    }
    const out = this.#outDecoder.decode();
    if (out) {
      this.#queue.push({ data: out, type: "stdout" });
    }
    const err = this.#errDecoder.decode();
    if (err) {
      this.#queue.push({ data: err, type: "stderr" });
    }
    this.#settled = true;
    this.#queue.push({
      exitCode,
      type: "exit",
      ...(this.#killSignal ? { signal: `SIG${this.#killSignal}` } : {}),
      ...(this.#escalated ? { escalated: true } : {}),
    });
    this.#queue.close();
    await this.#sidecar(buildTailCleanup(this.#dir));
  }

  /** The wrapper is gone and never wrote an exit status. */
  async #finishGone(): Promise<void> {
    if (this.#killSignal) {
      await this.#finish(128 + signalNumber(this.#killSignal));
      return;
    }
    this.#fail(
      this.#error("Provider", "streamed command ended without an exit status")
    );
  }

  #fail(error: unknown): void {
    if (this.#settled) {
      return;
    }
    this.#settled = true;
    this.#setPid(undefined, error);
    this.#queue.fail(error);
    if (this.#launched) {
      void this.#sidecar(buildTailCleanup(this.#dir));
    }
  }

  #setPid(value: string | undefined, error?: unknown): void {
    if (this.#pidSettled) {
      return;
    }
    this.#pidSettled = true;
    if (value === undefined) {
      this.#rejectPid(error);
    } else {
      this.#resolvePid(value);
    }
  }
}

/**
 * Build a streamer around an adapter's plain exec. Create one per sandbox
 * handle: it caches the capability probe for that sandbox.
 */
export function createTailStreamer(cfg: TailStreamerConfig): TailStreamer {
  const shared: Shared = {
    bootTimeoutMs: cfg.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS,
    cfg,
    opts: resolveTailStreaming(cfg.streaming),
  };
  return {
    exec(cmd, opts, ctx) {
      if (
        shared.opts.mode === "off" ||
        opts.stream === false ||
        opts.stdin !== undefined
      ) {
        return cfg.transport(cmd, opts, ctx);
      }
      return new TailRun(shared, cmd, opts, ctx, false);
    },
    kill: async (id, signal, ctx) => {
      if (!RUN_ID_RE.test(id)) {
        throw new SandboxError("NotFound", `no process ${id}`, {
          provider: cfg.provider,
        });
      }
      const sig = normalizeSignal(signal);
      assertTerminatingSignal(sig);
      try {
        await sendKill(shared, ctx, `${shared.opts.tmpDir}/${id}`, sig, {});
      } catch (error) {
        // A kill must never fail silently: report it.
        throw error instanceof SandboxError
          ? error
          : new SandboxError("Provider", `kill of process ${id} failed`, {
              cause: error,
              provider: cfg.provider,
            });
      }
    },
    options: shared.opts,
    owns: (id) => RUN_ID_RE.test(id),
    async spawn(cmd, opts, ctx) {
      if (shared.opts.mode === "off") {
        throw new NotSupportedError(
          cfg.provider ?? "unknown",
          'commands.spawn (streaming mode "off")'
        );
      }
      if (opts.stdin !== undefined) {
        throw new NotSupportedError(
          cfg.provider ?? "unknown",
          "commands.spawn with a stdin stream"
        );
      }
      const run = new TailRun(shared, cmd, opts, ctx, true);
      await run.pid;
      return run;
    },
  };
}
