/** Buddy merges log streams. Frame bytes inside the VM before they reach it. */
import { Buffer } from "node:buffer";

import { assertEnvKeys, shellQuote, SandboxError } from "../adapter/index.js";
import type { ExecOptions, FileBody } from "../adapter/index.js";

export async function bytes(body: FileBody): Promise<Uint8Array> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  return new Uint8Array(await new Response(body).arrayBuffer());
}

export interface CommandInput {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  stdin: string;
  timeoutMs?: number;
}

/** Exported to exercise the exact VM program with a real local Node process. */
export const COMMAND_PROGRAM = `
const {spawn}=require('node:child_process');
const input=JSON.parse(Buffer.from(process.argv[1],'base64').toString());
const frame=(type,data)=>process.stdout.write(JSON.stringify({type,data})+'\\n');
const child=spawn('/bin/bash',['-c',input.command],{
  cwd:input.cwd, env:{...process.env,...input.env}, detached:true, stdio:['pipe','pipe','pipe']
});
const terminate=()=>{try{process.kill(-child.pid,'SIGKILL')}catch{}};
let timer;
if(input.timeoutMs!==undefined) timer=setTimeout(()=>{frame('timeout','');terminate()},input.timeoutMs);
process.on('SIGTERM',()=>{terminate();process.exit(143)});
process.on('SIGINT',()=>{terminate();process.exit(130)});
child.stdout.on('data',data=>frame('stdout',data.toString('base64')));
child.stderr.on('data',data=>frame('stderr',data.toString('base64')));
child.stdin.on('error',()=>{});
child.on('error',error=>{frame('error',error.message)});
child.on('close',(code,signal)=>{clearTimeout(timer);process.exitCode=code??(signal==='SIGKILL'?137:signal==='SIGTERM'?143:1)});
child.stdin.end(Buffer.from(input.stdin,'base64'));
`;

export async function commandRequest(
  command: string,
  opts: ExecOptions
): Promise<string> {
  assertEnvKeys(opts.env);
  if (
    opts.timeoutMs !== undefined &&
    (!Number.isFinite(opts.timeoutMs) ||
      opts.timeoutMs <= 0 ||
      opts.timeoutMs > 2_147_483_647)
  )
    throw new SandboxError(
      "Validation",
      "Buddy command timeoutMs must be a finite positive int32 duration",
      { provider: "buddy" }
    );
  const input: CommandInput = {
    command,
    cwd: opts.cwd,
    env: opts.env,
    stdin:
      opts.stdin === undefined
        ? ""
        : Buffer.from(await bytes(opts.stdin)).toString("base64"),
    timeoutMs: opts.timeoutMs,
  };
  return `node -e ${shellQuote(COMMAND_PROGRAM)} ${shellQuote(Buffer.from(JSON.stringify(input)).toString("base64"))}`;
}

/**
 * The caller's command inside a framed Buddy command line, so process listings
 * show it instead of the wrapper. Anything unrecognized comes back unchanged.
 */
export function userCommand(raw: string | undefined = ""): string {
  const encoded = /^node -e '(?:[^']|'\\'')*' '([A-Za-z0-9+/=]+)'$/.exec(
    raw
  )?.[1];
  if (!encoded) return raw;
  try {
    const input: unknown = JSON.parse(
      Buffer.from(encoded, "base64").toString()
    );
    if (
      typeof input === "object" &&
      input !== null &&
      "command" in input &&
      typeof input.command === "string"
    )
      return input.command;
  } catch {
    /* Not one of ours. */
  }
  return raw;
}
