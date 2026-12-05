import type { ExecHandle, ExecSink, Sandbox } from "microsandbox";

import { AsyncQueue, SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  DriverExec,
  ExecOptions,
  FileBody,
  OutputEvent,
} from "../adapter/index.js";

const SIGNALS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGSTOP: 19,
  SIGCONT: 18,
};

export function signalNumber(signal: string): number {
  const value = SIGNALS[signal];
  if (value === undefined) {
    throw new SandboxError("Validation", `Unknown signal ${signal}`, {
      provider: "microsandbox",
    });
  }
  return value;
}

export function abortError(): SandboxError {
  return new SandboxError("Timeout", "Microsandbox operation aborted", {
    aborted: true,
    provider: "microsandbox",
    retryable: false,
  });
}

export function checkAbort(...signals: (AbortSignal | undefined)[]): void {
  if (signals.some((signal) => signal?.aborted)) {
    throw abortError();
  }
}

export function onAbort(
  signals: (AbortSignal | undefined)[],
  callback: () => void
): () => void {
  const unique = new Set(signals.filter((s) => s !== undefined));
  for (const signal of unique) {
    signal.addEventListener("abort", callback, { once: true });
  }
  return () => {
    for (const signal of unique) {
      signal.removeEventListener("abort", callback);
    }
  };
}

/** Race startup, but retain ownership of any resource delivered after cancellation. */
export async function acquire<T>(
  start: () => Promise<T>,
  signals: (AbortSignal | undefined)[],
  cleanup: (resource: T) => Promise<void>,
  cancel?: () => void
): Promise<T> {
  checkAbort(...signals);
  let aborted = false;
  let rejectAbort: (error: unknown) => void = () => {};
  const abort = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const remove = onAbort(signals, () => {
    aborted = true;
    rejectAbort(abortError());
    try {
      cancel?.();
    } catch {
      // A late result still goes through cleanup below.
    }
  });
  try {
    const pending = start().then(async (resource) => {
      if (aborted) {
        await cleanup(resource);
        throw abortError();
      }
      return resource;
    });
    return await Promise.race([pending, abort]);
  } finally {
    remove();
  }
}

type ExecBuilder = Parameters<Parameters<Sandbox["execStreamWith"]>[1]>[0];

export function configureExec(
  builder: ExecBuilder,
  cmd: string,
  opts: ExecOptions,
  tty = false
): ExecBuilder {
  builder.args(["-c", cmd]).stdinPipe().tty(tty);
  if (opts.cwd !== undefined) {
    builder.cwd(opts.cwd);
  }
  if (opts.env !== undefined) {
    builder.envs(opts.env);
  }
  if (opts.user !== undefined) {
    builder.user(opts.user);
  }
  if (opts.timeoutMs !== undefined) {
    builder.timeoutMilliseconds(opts.timeoutMs);
  }
  return builder;
}

/** Pump immediately, so ignored pid/output promises never own a rejection. */
export function exec(
  sandbox: Sandbox,
  cmd: string,
  opts: ExecOptions,
  ctx: CallContext,
  tty = false
): DriverExec & { resize(rows: number, cols: number): Promise<void> } {
  const queue = new AsyncQueue<OutputEvent>();
  let resolvePid: (id: string) => void = () => {};
  let rejectPid: (error: unknown) => void = () => {};
  const pid = new Promise<string>((resolve, reject) => {
    resolvePid = resolve;
    rejectPid = reject;
  });
  void pid.catch(() => {});
  let running: ExecHandle | undefined;
  let sink: ExecSink | null = null;
  const getSink = (): ExecSink | null => sink;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished = false;
  let failure: Error | undefined;
  let killRequested: string | undefined;
  let removeAbort = () => {};
  const fail = (error: unknown) => {
    if (finished) {
      return;
    }
    failure = error instanceof Error ? error : new Error(String(error));
    removeAbort();
    rejectPid(failure);
    queue.fail(failure);
    // oxlint-disable-next-line promise/no-promise-in-callback -- abort handlers must close async SDK resources.
    void reader?.cancel(error).catch(() => {});
    // oxlint-disable-next-line promise/no-promise-in-callback -- abort handlers must close async SDK resources.
    void running?.kill().catch(() => {});
  };
  removeAbort = onAbort([opts.signal, ctx.signal], () => fail(abortError()));
  const startup = (async () => {
    checkAbort(opts.signal, ctx.signal);
    const handle = await sandbox.execStreamWith("/bin/sh", (b) =>
      configureExec(b, cmd, opts, tty)
    );
    running = handle;
    if (failure instanceof Error) {
      // oxlint-disable-next-line eslint/no-throw-literal -- retain the original typed SDK Error for normalization.
      throw failure;
    }
    if (killRequested !== undefined) {
      await handle.signal(signalNumber(killRequested));
    }
    sink = await handle.takeStdin();
    return handle;
  })();
  void startup.catch(() => {});

  const writeBody = async (body: FileBody) => {
    if (!sink) {
      throw new SandboxError("Provider", "Microsandbox did not supply stdin");
    }
    if (body instanceof ReadableStream) {
      reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done || failure !== undefined || finished) {
            break;
          }
          await sink.write(value);
        }
      } finally {
        reader.releaseLock();
        reader = undefined;
      }
    } else {
      await sink.write(body);
    }
    await sink.close();
  };

  void (async () => {
    let input: Promise<void> | undefined;
    try {
      const handle = await startup;
      if (opts.stdin !== undefined) {
        input = writeBody(opts.stdin);
        void input.catch(fail);
      }
      const stdout = new TextDecoder();
      const stderr = new TextDecoder();
      let code: number | undefined;
      for await (const event of handle) {
        if (failure instanceof Error) {
          // oxlint-disable-next-line eslint/no-throw-literal -- retain the original typed SDK Error for normalization.
          throw failure;
        }
        switch (event.kind) {
          case "started":
            resolvePid(String(event.pid));
            break;
          case "stdout":
          case "stderr": {
            const decoder = event.kind === "stdout" ? stdout : stderr;
            const data = decoder.decode(event.data, { stream: true });
            if (data) {
              queue.push({ data, type: event.kind });
            }
            break;
          }
          case "exited":
            code = event.code;
            break;
          default: {
            const exhaustive: never = event;
            throw new Error(`Unknown Microsandbox event: ${exhaustive}`);
          }
        }
      }
      if (failure instanceof Error) {
        // oxlint-disable-next-line eslint/no-throw-literal -- retain the original typed SDK Error for normalization.
        throw failure;
      }
      code ??= (await handle.wait()).code;
      for (const [type, decoder] of [
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const) {
        const data = decoder.decode();
        if (data) {
          queue.push({ data, type });
        }
      }
      // Some failed starts have only a terminal event, without a guest pid.
      resolvePid("");
      queue.push({ exitCode: code, type: "exit" });
      queue.close();
    } catch (error) {
      fail(error);
    } finally {
      finished = true;
      removeAbort();
      await reader?.cancel().catch(() => {});
      await input?.catch(() => {});
      await getSink()
        ?.close()
        .catch(() => {});
      await running?.[Symbol.asyncDispose]().catch(() => {});
    }
  })();

  return {
    [Symbol.asyncIterator]: () => queue.iterator(),
    async closeStdin() {
      await startup;
      await sink?.close();
    },
    async kill(signal = "SIGKILL") {
      signalNumber(signal);
      if (finished) {
        return;
      }
      killRequested = signal;
      if (running) {
        await running.signal(signalNumber(signal));
      }
    },
    pid,
    async resize(rows, cols) {
      await (await startup).resize(rows, cols);
    },
    async writeStdin(data) {
      await startup;
      if (!sink) {
        throw new SandboxError("Provider", "Microsandbox did not supply stdin");
      }
      await sink.write(data);
    },
  };
}
