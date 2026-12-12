/**
 * A tiny provider that runs commands on THIS machine, inside a throwaway temp
 * directory, so the example can run real `node` offline with no Docker and no
 * key. It implements only the required driver methods (`exec`, `readFile`,
 * `writeFile`, `getInfo`, `destroy`), which is the authoring kit's minimum.
 *
 * It is NOT a sandbox. Commands run as you, with your environment, and can
 * touch anything you can. Only the file tools are confined to the temp dir.
 * That is fine for a scripted model running a script written in this repo; do
 * not point a real model at it. For a real model, set `SBOX_PROVIDER`.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";

import { baseCapabilities, defaultFlags } from "sbox-sdk/adapter";
import type {
  DriverExec,
  DriverHandle,
  OutputEvent,
  SandboxProvider,
} from "sbox-sdk/adapter";

/** Map a sandbox path onto the temp dir. `..` cannot climb out of it. */
const hostPath = (root: string, path: string): string =>
  join(root, posix.normalize(`/${path}`));

const execFileAsync = promisify(execFile);

const toEvents = (
  stdout: string,
  stderr: string,
  exitCode: number
): OutputEvent[] => [
  ...(stdout ? [{ data: stdout, type: "stdout" } as const] : []),
  ...(stderr ? [{ data: stderr, type: "stderr" } as const] : []),
  { exitCode, type: "exit" },
];

/** Output is buffered and replayed, not streamed live. Fine for a script. */
const runShell = (
  root: string,
  command: string,
  opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number }
): DriverExec => {
  const abort = new AbortController();
  const events = (async (): Promise<OutputEvent[]> => {
    try {
      const { stderr, stdout } = await execFileAsync("sh", ["-c", command], {
        cwd: opts.cwd ? hostPath(root, opts.cwd) : root,
        env: { ...process.env, ...opts.env },
        maxBuffer: 16 * 1024 * 1024,
        signal: abort.signal,
        timeout: opts.timeoutMs,
      });
      return toEvents(stdout, stderr, 0);
    } catch (error) {
      // A non-zero exit rejects; the driver contract wants an exit event.
      const failed = error as {
        code?: number | string;
        message: string;
        stderr?: string;
        stdout?: string;
      };
      return toEvents(
        failed.stdout ?? "",
        failed.stderr || failed.message,
        typeof failed.code === "number" ? failed.code : 1
      );
    }
  })();
  return {
    kill: () => {
      abort.abort();
      return Promise.resolve();
    },
    pid: Promise.resolve("0"),
    async *[Symbol.asyncIterator]() {
      yield* await events;
    },
  };
};

export const localProvider = (): SandboxProvider => {
  const roots = new Map<string, string>();
  let counter = 0;

  const handle = (id: string, root: string): DriverHandle => ({
    destroy: async () => {
      roots.delete(id);
      await rm(root, { force: true, recursive: true });
    },
    exec: (cmd, opts) => runShell(root, cmd, opts),
    getInfo: () => ({
      id,
      metadata: {},
      provider: "local",
      raw: root,
      state: "running",
    }),
    id,
    raw: root,
    readFile: async (path) =>
      new Uint8Array(await readFile(hostPath(root, path))),
    writeFile: async (path, data) => {
      const file = hostPath(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    },
  });

  return {
    capabilities: baseCapabilities(),
    connect: (id) => {
      const root = roots.get(id);
      if (!root) {
        throw new Error(`no local sandbox ${id}`);
      }
      return handle(id, root);
    },
    create: async () => {
      counter += 1;
      const id = `local_${counter}`;
      const root = await mkdtemp(join(tmpdir(), "sbox-analyst-"));
      roots.set(id, root);
      return handle(id, root);
    },
    flags: defaultFlags({ exitCodeNative: true, perCommandEnvCwd: true }),
    name: "local",
  };
};
