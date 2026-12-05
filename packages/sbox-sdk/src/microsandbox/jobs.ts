import type { Job, JobAttachment, Sandbox } from "microsandbox";

import { AsyncQueue, SandboxError } from "../adapter/index.js";
import type {
  CallContext,
  DriverProcess,
  ExecOptions,
  OutputEvent,
} from "../adapter/index.js";
import {
  abortError,
  acquire,
  checkAbort,
  configureExec,
  onAbort,
  signalNumber,
} from "./execution.js";

export async function spawn(
  sandbox: Sandbox,
  cmd: string,
  opts: ExecOptions,
  ctx: CallContext
): Promise<DriverProcess> {
  const job = await acquire(
    () =>
      sandbox.execDetachedWith("/bin/sh", (b) => configureExec(b, cmd, opts)),
    [opts.signal, ctx.signal],
    (late) => late.kill()
  );
  try {
    return await attach(job, opts, ctx);
  } catch (error) {
    await job.kill().catch(() => {});
    throw error;
  }
}

export async function attach(
  job: Job,
  opts: ExecOptions,
  ctx: CallContext
): Promise<DriverProcess> {
  const signals = [opts.signal, ctx.signal];
  const attachment = await acquire(
    () => job.attachWith((b) => b.replayRecent(1024 * 1024)),
    signals,
    (late) => late.detach()
  );
  return bridge(job, attachment, opts, ctx);
}

function bridge(
  job: Job,
  attachment: JobAttachment,
  opts: ExecOptions,
  ctx: CallContext
): DriverProcess {
  const queue = new AsyncQueue<OutputEvent>();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished = false;
  let failure: Error | undefined;
  // Only an explicit abort kills the job. A broken or truncated attachment
  // detaches; the background job keeps running and can be reconnected.
  const fail = (error: unknown, kill = false) => {
    if (finished) {
      return;
    }
    failure = error instanceof Error ? error : new Error(String(error));
    remove();
    queue.fail(failure);
    // oxlint-disable-next-line promise/no-promise-in-callback -- abort handlers must close async SDK resources.
    void reader?.cancel(error).catch(() => {});
    if (kill) {
      // oxlint-disable-next-line promise/no-promise-in-callback -- abort handlers must close async SDK resources.
      void job.kill().catch(() => {});
    }
    // oxlint-disable-next-line promise/no-promise-in-callback -- abort handlers must close async SDK resources.
    void attachment.detach().catch(() => {});
  };
  const remove = onAbort([opts.signal, ctx.signal], () =>
    fail(abortError(), true)
  );
  const write = async (data: Uint8Array) => {
    // The native attachment admits at most 16 KiB per call.
    for (let offset = 0; offset < data.length; offset += 16 * 1024) {
      await attachment.writeStdin(data.subarray(offset, offset + 16 * 1024));
    }
  };
  const input = async () => {
    if (opts.stdin === undefined) {
      return;
    }
    if (opts.stdin instanceof ReadableStream) {
      reader = opts.stdin.getReader();
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done || finished || failure !== undefined) {
            break;
          }
          await write(next.value);
        }
      } finally {
        reader.releaseLock();
        reader = undefined;
      }
    } else {
      await write(
        typeof opts.stdin === "string"
          ? new TextEncoder().encode(opts.stdin)
          : opts.stdin
      );
    }
    await job.eof();
  };
  void (async () => {
    let inputTask: Promise<void> | undefined;
    try {
      checkAbort(opts.signal, ctx.signal);
      inputTask = input();
      void inputTask.catch(fail);
      const stdout = new TextDecoder();
      const stderr = new TextDecoder();
      let completed = false;
      for await (const event of attachment) {
        if (failure instanceof Error) {
          // oxlint-disable-next-line eslint/no-throw-literal -- retain the original typed SDK Error for normalization.
          throw failure;
        }
        if (event.type === "gap") {
          // Output older than the replay window was dropped (a chatty job
          // attached late). Keep streaming what follows.
          continue;
        }
        if (event.type === "output") {
          const { source, data } = event.value;
          if (source === "stdin_error") {
            throw new SandboxError("Provider", new TextDecoder().decode(data));
          }
          const type = source === "stderr" ? "stderr" : "stdout";
          const text = (type === "stderr" ? stderr : stdout).decode(data, {
            stream: true,
          });
          if (text) {
            queue.push({ data: text, type });
          }
        } else if (event.type === "completed") {
          if (event.value.timedOut) {
            throw new SandboxError("Timeout", "Microsandbox job timed out");
          }
          if (event.value.exitCode === null) {
            throw new SandboxError(
              "Provider",
              event.value.error ?? "Microsandbox job has no exit code"
            );
          }
          for (const [type, decoder] of [
            ["stdout", stdout],
            ["stderr", stderr],
          ] as const) {
            const data = decoder.decode();
            if (data) {
              queue.push({ data, type });
            }
          }
          queue.push({ exitCode: event.value.exitCode, type: "exit" });
          completed = true;
          break;
        }
      }
      if (!completed) {
        throw new SandboxError(
          "Provider",
          "Microsandbox job attachment ended without completion"
        );
      }
      queue.close();
    } catch (error) {
      fail(error, error instanceof SandboxError && error.aborted);
    } finally {
      finished = true;
      remove();
      await reader?.cancel().catch(() => {});
      await inputTask?.catch(() => {});
      await attachment.detach().catch(() => {});
    }
  })();
  return {
    [Symbol.asyncIterator]: () => queue.iterator(),
    closeStdin: () => job.eof(),
    id: job.id,
    kill: (signal = "SIGKILL") => job.signal(signalNumber(signal)),
    pid: Promise.resolve(job.id),
    writeStdin: write,
  };
}
