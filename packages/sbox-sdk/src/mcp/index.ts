/**
 * `sbox-sdk/mcp` — an MCP server over any sandbox provider. Claude Code,
 * Cursor, Codex and any other MCP client get tools to create sandboxes, run
 * commands, move files, run background processes and open preview URLs, on
 * whatever provider (or router, or `cloud()`) the client was built with.
 *
 * ```ts
 * import { createMcpServer } from "sbox-sdk/mcp";
 * import { e2b } from "sbox-sdk/e2b";
 * import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
 *
 * const mcp = createMcpServer({ provider: e2b() });
 * await mcp.connect(new StdioServerTransport());
 * ```
 *
 * The per-sandbox tools reuse the agent-tools registry (`sbox-sdk/agent-tools`)
 * — same schemas, descriptions and execution — with a `sandboxId` added, since
 * one MCP session can hold several sandboxes. Sandboxes the session creates are
 * destroyed when the server closes, unless `keepAlive` is set.
 *
 * `@modelcontextprotocol/sdk` and `zod` are optional peer dependencies of
 * `sbox-sdk`, so `npm i sbox-sdk` stays a single package. Run the CLI
 * through `npx -y -p sbox-sdk -p @modelcontextprotocol/sdk -p zod sbox mcp`
 * or install the two next to `sbox-sdk`.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import pkg from "../../package.json" with { type: "json" };
import {
  ANNOTATIONS,
  TOOL_META,
  createSandboxTools,
} from "../agent-tools/registry.js";
import type { Risk, ToolAnnotations, ToolName } from "../agent-tools/types.js";
import { SIZE_PRESETS } from "../internal/capabilities.js";
import type { SizePreset } from "../internal/capabilities.js";
import { createSandboxClient } from "../internal/client.js";
import type {
  Process,
  Sandbox,
  SandboxClient,
  SandboxProvider,
  SandboxSpec,
  TelemetryOptions,
} from "../internal/types.js";

// ---------------------------------------------------------------------------
// public types
// ---------------------------------------------------------------------------

/** Every tool the server can expose. */
export type McpToolName =
  | "sbox_create"
  | "sbox_list"
  | "sbox_destroy"
  | "sbox_exec"
  | "sbox_fs_write"
  | "sbox_fs_read"
  | "sbox_fs_list"
  | "sbox_process_start"
  | "sbox_process_output"
  | "sbox_process_kill"
  | "sbox_expose_port";

export const MCP_TOOL_NAMES: readonly McpToolName[] = [
  "sbox_create",
  "sbox_list",
  "sbox_destroy",
  "sbox_exec",
  "sbox_fs_write",
  "sbox_fs_read",
  "sbox_fs_list",
  "sbox_process_start",
  "sbox_process_output",
  "sbox_process_kill",
  "sbox_expose_port",
];

/** Opt-ins that widen what the agent may touch. All off by default. */
export interface McpAllow {
  /**
   * Let tools act on sandboxes this server did not create, by id (and list
   * the provider's sandboxes in `sbox_list`). Off by default: the agent only
   * reaches sandboxes it made in this session.
   */
  existingSandboxes?: boolean;
  /**
   * Let `destructive` tools (`sbox_destroy`, `sbox_process_kill`) act on
   * sandboxes this session did not create. Off by default: destructive calls
   * are allowed only against sandboxes created in this session — destroying
   * anything else is denied with a tool error.
   */
  destructive?: boolean;
  /**
   * Let `privileged` tools (`sbox_expose_port`, which publishes a URL anyone
   * can open) run at all. Off by default: they are denied with a tool error.
   */
  privileged?: boolean;
}

/** Size, time and count limits. Defaults in brackets. */
export interface McpLimits {
  /** Sandboxes this session may hold at once. [5] */
  sandboxes?: number;
  /** Characters per stream returned by one tool call; longer output is truncated with a marker. [20 000] */
  outputChars?: number;
  /** Command timeout when the agent sets none. [120 000 ms] */
  commandTimeoutMs?: number;
  /** Highest command timeout the agent may ask for. [600 000 ms] */
  maxCommandTimeoutMs?: number;
  /** Sandbox lifetime when the agent sets none, on providers that support one. [3 600 000 ms] */
  ttlMs?: number;
  /** Longest sandbox lifetime the agent may ask for. [86 400 000 ms] */
  maxTtlMs?: number;
  /**
   * How long close() waits for sandbox destroys before giving up and
   * reporting the ids that may still be running. [10 000 ms]
   */
  shutdownTimeoutMs?: number;
}

interface BaseOptions {
  /** Only register these tools. Default: every tool the provider supports. */
  tools?: readonly McpToolName[];
  allow?: McpAllow;
  limits?: McpLimits;
  /** Leave the session's sandboxes running when the server closes. */
  keepAlive?: boolean;
  /**
   * Secret values (API keys, tokens) to scrub from every tool result. Values
   * shorter than 8 characters are ignored.
   */
  redact?: readonly string[];
  /**
   * Anonymous usage telemetry for the client this server builds (provider
   * option only). `false` disables it; the `DO_NOT_TRACK`, `SBOX_TELEMETRY`,
   * `SBOX_TELEMETRY_DISABLED` and `SBOX_DISABLE_TELEMETRY` env opt-outs are
   * honoured either way. Ignored when `client` is passed — use that client's
   * own setting.
   */
  telemetry?: boolean | TelemetryOptions;
  /** Server name reported to MCP clients. Default `"sbox"`. */
  name?: string;
}

export type CreateMcpServerOptions = BaseOptions &
  (
    | {
        /** A client you built (with a router, plugins, fallback…). Not disposed on close. */
        client: SandboxClient;
        provider?: undefined;
      }
    | {
        /** A provider; the server builds and owns the client. */
        provider: SandboxProvider;
        client?: undefined;
      }
  );

export interface SboxMcpServer {
  /** The underlying MCP SDK server, for advanced use (extra tools, resources). */
  readonly server: McpServer;
  /** The tools this server registered. */
  readonly tools: readonly McpToolName[];
  /** Attach to a transport (stdio, Streamable HTTP, in-memory). */
  connect(transport: Transport): Promise<void>;
  /** Ids of the sandboxes this session currently holds. */
  sandboxIds(): string[];
  /**
   * Destroy the sandboxes this session created (unless `keepAlive`), dispose
   * the client if the server built it, and close the transport. Idempotent;
   * also runs when the transport closes.
   */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Risk class per MCP tool — the same vocabulary the agent-tools registry
 * (`sbox-sdk/agent-tools`) uses, plus `"privileged"`, which only exists in
 * PR #95's wider `Risk` union (egress loosening, `expose_port`, long TTLs).
 * Once #95 merges, the registry-backed rows here can be derived from each
 * tool's `spec.risk`/`riskFor` and this map shrinks to the MCP-only tools
 * (`sbox_create`, `sbox_list`, `sbox_destroy`, `sbox_process_*`).
 */
type McpToolRisk = Risk | "privileged";

const MCP_TOOL_RISK: Record<McpToolName, McpToolRisk> = {
  sbox_create: "mutating",
  sbox_destroy: "destructive",
  sbox_exec: "mutating",
  sbox_expose_port: "privileged",
  sbox_fs_list: "safe",
  sbox_fs_read: "safe",
  sbox_fs_write: "mutating",
  sbox_list: "safe",
  sbox_process_kill: "destructive",
  sbox_process_output: "safe",
  sbox_process_start: "mutating",
};

const DEFAULTS: Required<McpLimits> = {
  commandTimeoutMs: 120_000,
  maxCommandTimeoutMs: 600_000,
  maxTtlMs: 86_400_000,
  outputChars: 20_000,
  sandboxes: 5,
  shutdownTimeoutMs: 10_000,
  ttlMs: 3_600_000,
};

/** Marker inserted where output was cut. Stable so clients can detect it. */
export const TRUNCATION_MARKER = "[sbox: output truncated";

/**
 * Cap `text` at `max` characters. `keep: "both"` keeps the start and the end
 * (command output: the error is usually at the end), `"head"` keeps the start.
 */
export function truncateOutput(
  text: string,
  max: number,
  keep: "both" | "head" = "both"
): string {
  if (text.length <= max) {
    return text;
  }
  const cut = text.length - max;
  const marker = `\n${TRUNCATION_MARKER}: ${cut} of ${text.length} characters omitted]\n`;
  if (keep === "head") {
    return `${text.slice(0, max)}${marker}`;
  }
  const head = Math.floor(max * 0.4);
  return `${text.slice(0, head)}${marker}${text.slice(text.length - (max - head))}`;
}

function makeRedactor(secrets: readonly string[]): (s: string) => string {
  const values = [...new Set(secrets)]
    .filter((v) => typeof v === "string" && v.length >= 8)
    .toSorted((a, b) => b.length - a.length);
  if (values.length === 0) {
    return (s) => s;
  }
  return (s) => {
    let out = s;
    for (const v of values) {
      out = out.split(v).join("[redacted]");
    }
    return out;
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A failure the agent should read as-is. */
class ToolError extends Error {
  override name = "ToolError";
}

interface Reply {
  text: string;
  isError?: boolean;
}

/** Keeps the most recent `max` characters of a stream. */
class TailBuffer {
  #buf = "";
  #dropped = 0;
  readonly #max: number;

  constructor(max: number) {
    this.#max = max;
  }

  push(chunk: string): void {
    this.#buf += chunk;
    if (this.#buf.length > this.#max) {
      this.#dropped += this.#buf.length - this.#max;
      this.#buf = this.#buf.slice(this.#buf.length - this.#max);
    }
  }

  /** Return and clear what has accumulated since the last take. */
  take(): string {
    const out =
      this.#dropped > 0
        ? `${TRUNCATION_MARKER}: ${this.#dropped} earlier characters dropped]\n${this.#buf}`
        : this.#buf;
    this.#buf = "";
    this.#dropped = 0;
    return out;
  }
}

interface ProcessState {
  readonly id: string;
  readonly command: string;
  readonly process: Process;
  readonly stdout: TailBuffer;
  readonly stderr: TailBuffer;
  /** Resolves once both streams are drained and the exit code is known. */
  readonly settled: Promise<void>;
  exitCode?: number;
  error?: string;
}

interface Held {
  readonly sandbox: Sandbox;
  /** true when this session created it (and so destroys it on close). */
  readonly owned: boolean;
  readonly processes: Map<string, ProcessState>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

const sandboxIdField = z
  .string()
  .min(1)
  .describe("Id of the sandbox, as returned by sbox_create");

// ---------------------------------------------------------------------------
// createMcpServer
// ---------------------------------------------------------------------------

/**
 * Build an MCP server that drives sandboxes through `client` (or a client
 * built from `provider`). Tools are capability-aware: a provider without port
 * exposure gets no `sbox_expose_port`, one without background processes no
 * `sbox_process_*`, and `sbox_create` only offers sizes and a lifetime when
 * the provider honours them.
 */
export function createMcpServer(opts: CreateMcpServerOptions): SboxMcpServer {
  const ownsClient = opts.client === undefined;
  const client: SandboxClient =
    opts.client ??
    createSandboxClient({
      provider: opts.provider,
      telemetry: opts.telemetry,
    });
  const limits = { ...DEFAULTS, ...opts.limits };
  const allow = opts.allow ?? {};
  const keepAlive = opts.keepAlive === true;
  const redact = makeRedactor(opts.redact ?? []);
  const caps = client.capabilities;
  const supported = (c: keyof typeof caps.map): boolean =>
    caps.map[c] !== "unsupported";

  const held = new Map<string, Held>();
  let creating = 0;
  let closed = false;
  let shutdown: Promise<void> | undefined;

  const server = new McpServer(
    { name: opts.name ?? "sbox", version: pkg.version },
    {
      instructions: `Sandboxes are isolated machines for running code. Call sbox_create first and pass the returned sandboxId to the other tools. ${
        keepAlive
          ? "Sandboxes you create keep running after this session ends"
          : "Sandboxes you create are destroyed when this session ends"
      }; call sbox_destroy when you are done with one.${
        allow.privileged ? "" : " Server policy: sbox_expose_port is disabled."
      }${
        allow.destructive
          ? ""
          : " Destructive tools only act on sandboxes this session created."
      }`,
    }
  );

  const wanted = new Set<McpToolName>(opts.tools ?? MCP_TOOL_NAMES);
  const available = (name: McpToolName): boolean => {
    switch (name) {
      case "sbox_expose_port":
        return supported("exposePort");
      case "sbox_process_start":
      case "sbox_process_output":
      case "sbox_process_kill":
        return supported("background");
      default:
        return true;
    }
  };
  const registered: McpToolName[] = [];

  const reply = (r: Reply): CallToolResult => ({
    content: [{ text: redact(r.text), type: "text" }],
    ...(r.isError ? { isError: true } : {}),
  });

  function register<S extends z.ZodRawShape>(
    name: McpToolName,
    def: {
      title: string;
      description: string;
      shape: S;
      annotations: ToolAnnotations;
    },
    run: (args: z.infer<z.ZodObject<S>>, signal: AbortSignal) => Promise<Reply>
  ): void {
    if (!(wanted.has(name) && available(name))) {
      return;
    }
    registered.push(name);
    const inputSchema = z.object(def.shape).strict();
    // The SDK's generic callback type is too deep to infer through `S`.
    const handler = async (
      args: unknown,
      extra: { signal: AbortSignal }
    ): Promise<CallToolResult> => {
      if (closed) {
        return reply({
          isError: true,
          text: "sbox: the server is shutting down",
        });
      }
      const denied = policyDeny(name, args);
      if (denied) {
        return reply({ isError: true, text: denied });
      }
      try {
        return reply(await run(args as z.infer<z.ZodObject<S>>, extra.signal));
      } catch (error) {
        return reply({
          isError: true,
          text:
            error instanceof ToolError
              ? error.message
              : `${name} failed: ${message(error)}`,
        });
      }
    };
    server.registerTool(
      name,
      {
        annotations: { ...def.annotations, title: def.title },
        description: def.description,
        inputSchema,
        title: def.title,
      },
      handler as never
    );
  }

  const get = async (id: string, signal?: AbortSignal): Promise<Held> => {
    const h = held.get(id);
    if (h) {
      return h;
    }
    if (!allow.existingSandboxes) {
      throw new ToolError(
        `Unknown sandbox "${id}". Create one with sbox_create; this server only reaches sandboxes created in this session.`
      );
    }
    const sandbox = await client.connect(id, { signal });
    const entry: Held = { owned: false, processes: new Map(), sandbox };
    held.set(id, entry);
    return entry;
  };

  /**
   * Server-side policy gate. MCP tool annotations are only hints — clients
   * are not required to gate on them — so the risky classes are enforced
   * here: `privileged` tools are off unless `allow.privileged`, and
   * `destructive` tools only reach sandboxes this session created unless
   * `allow.destructive`. `mutating` and `safe` calls always pass.
   *
   * Minimal local version of the agent-tools `enforcePolicy` (`SandboxPolicy`
   * needs a `ToolSpec`, which the MCP-only tools don't have). After PR #95
   * merges — its `Risk` gains `"privileged"` and `enforcePolicy` fails closed
   * — this can delegate to `decide`/`enforcePolicy` for the registry-backed
   * tools and keep only the ownership check.
   */
  const policyDeny = (name: McpToolName, args: unknown): string | null => {
    const risk = MCP_TOOL_RISK[name];
    if (risk === "privileged" && !allow.privileged) {
      return `Denied by server policy: ${name} publishes a URL anyone can open, and privileged tools are off. To enable it, restart the server with --allow-privileged or SBOX_MCP_ALLOW_PRIVILEGED=1.`;
    }
    if (risk === "destructive" && !allow.destructive) {
      const sandboxId = (args as { sandboxId?: unknown }).sandboxId;
      const owned =
        typeof sandboxId === "string" && held.get(sandboxId)?.owned === true;
      if (!owned) {
        return `Denied by server policy: ${name} is destructive and may only act on sandboxes created by this MCP session. To let it act on any sandbox the server can reach, restart with --allow-destructive or SBOX_MCP_ALLOW_DESTRUCTIVE=1.`;
      }
    }
    return null;
  };

  /** Run one registry tool against a sandbox — the same code every framework adapter runs. */
  const runShared = async (
    sandbox: Sandbox,
    name: ToolName,
    input: Record<string, unknown>,
    signal: AbortSignal
  ) => {
    const [spec] = createSandboxTools(sandbox, { only: [name] });
    if (!spec) {
      throw new ToolError(`${name} is not available on ${sandbox.provider}`);
    }
    return await spec.execute(input, { sandbox, signal });
  };

  /** Kill `proc` when `signal` fires; returns a detacher. */
  const killOnAbort = (
    proc: { kill(): Promise<void> },
    signal: AbortSignal
  ): (() => void) => {
    const onAbort = () => {
      void proc.kill().catch(() => {});
    };
    if (signal.aborted) {
      onAbort();
      return () => {};
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  };

  // ---- sbox_create ---------------------------------------------------------

  const sizes = SIZE_PRESETS.filter((s) => caps.flags.sizes[s] !== undefined);
  const ttlFidelity = caps.flags.specSupport.maxAgeMs;
  const ttlSupported = ttlFidelity === "exact" || ttlFidelity === "approximate";

  const createShape = {
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe("Environment variables set for every command in the sandbox"),
    template: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Template, image or snapshot alias to boot from (${client.provider} ids). Omit for the provider default.`
      ),
    ...(sizes.length > 0
      ? {
          size: z
            .enum(sizes as [SizePreset, ...SizePreset[]])
            .optional()
            .describe(`Machine size. Omit for the provider default.`),
        }
      : {}),
    ...(ttlSupported
      ? {
          ttlMs: z
            .number()
            .int()
            .positive()
            .max(limits.maxTtlMs)
            .optional()
            .describe(
              `Hard lifetime in milliseconds; the sandbox is removed after it. Default ${limits.ttlMs}.`
            ),
        }
      : {}),
  };

  register(
    "sbox_create",
    {
      annotations: { ...ANNOTATIONS.mutating, openWorldHint: true },
      description: `Create a new sandbox on ${client.provider} and return its id. Pass that id as sandboxId to the other sbox_* tools. At most ${limits.sandboxes} sandboxes at once; destroy ones you no longer need.`,
      shape: createShape,
      title: "Create sandbox",
    },
    async (args, signal) => {
      const a = args as {
        env?: Record<string, string>;
        template?: string;
        size?: SizePreset;
        ttlMs?: number;
      };
      const ownedCount = [...held.values()].filter((h) => h.owned).length;
      if (ownedCount + creating >= limits.sandboxes) {
        throw new ToolError(
          `Sandbox limit reached (${limits.sandboxes}). Destroy one with sbox_destroy first.`
        );
      }
      const spec: SandboxSpec = {
        env: a.env,
        signal,
        size: a.size,
        template: a.template,
      };
      if (ttlSupported) {
        spec.lifecycle = { maxAgeMs: a.ttlMs ?? limits.ttlMs };
      }
      creating++;
      let sandbox: Sandbox;
      try {
        sandbox = await client.create(spec);
      } finally {
        creating--;
      }
      if (closed) {
        if (!keepAlive) {
          await sandbox.destroy().catch(() => {});
        }
        throw new ToolError("sbox: the server closed while creating");
      }
      held.set(sandbox.id, {
        owned: true,
        processes: new Map(),
        sandbox,
      });
      const extras: string[] = [];
      if (
        allow.privileged &&
        registered.includes("sbox_expose_port") &&
        sandbox.can("exposePort")
      ) {
        extras.push("sbox_expose_port");
      }
      if (
        registered.includes("sbox_process_start") &&
        sandbox.can("background")
      ) {
        extras.push("sbox_process_start");
      }
      const lines = [
        `Created sandbox ${sandbox.id} on ${sandbox.provider}.`,
        `sandboxId: ${sandbox.id}`,
      ];
      if (spec.lifecycle?.maxAgeMs) {
        lines.push(
          `Lifetime: ${Math.round(spec.lifecycle.maxAgeMs / 1000)}s, then the provider removes it.`
        );
      }
      if (extras.length > 0) {
        lines.push(`Also supports: ${extras.join(", ")}.`);
      }
      lines.push(
        keepAlive
          ? "It keeps running after this session ends."
          : "It is destroyed when this session ends."
      );
      return { text: lines.join("\n") };
    }
  );

  // ---- sbox_list -----------------------------------------------------------

  register(
    "sbox_list",
    {
      annotations: ANNOTATIONS.readOnly,
      description: allow.existingSandboxes
        ? "List the sandboxes held by this session, then the other sandboxes on the provider account."
        : "List the sandboxes created in this session.",
      shape: {},
      title: "List sandboxes",
    },
    async () => {
      const lines: string[] = [];
      for (const [id, h] of held) {
        const running = [...h.processes.values()].filter(
          (p) => p.exitCode === undefined && p.error === undefined
        ).length;
        lines.push(
          `${id}  provider=${h.sandbox.provider}  ${h.owned ? "created here" : "connected"}${running ? `  processes=${running}` : ""}`
        );
      }
      if (lines.length === 0) {
        lines.push("(no sandboxes in this session)");
      }
      if (allow.existingSandboxes && supported("list")) {
        const others: string[] = [];
        for await (const info of client.list({ limit: 50 })) {
          if (!held.has(info.id)) {
            others.push(`${info.id}  state=${info.state}`);
          }
        }
        lines.push("", "Other sandboxes on the account:");
        lines.push(...(others.length > 0 ? others : ["(none)"]));
      }
      return { text: lines.join("\n") };
    }
  );

  // ---- sbox_destroy --------------------------------------------------------

  register(
    "sbox_destroy",
    {
      annotations: ANNOTATIONS.destructive,
      description:
        "Destroy a sandbox and everything in it. This cannot be undone.",
      shape: { sandboxId: sandboxIdField },
      title: "Destroy sandbox",
    },
    async ({ sandboxId }, signal) => {
      const h = await get(sandboxId, signal);
      await h.sandbox.destroy();
      held.delete(sandboxId);
      return { text: `Destroyed sandbox ${sandboxId}.` };
    }
  );

  // ---- sbox_exec -----------------------------------------------------------

  const timeoutNote = `Timeout defaults to ${limits.commandTimeoutMs / 1000}s (max ${limits.maxCommandTimeoutMs / 1000}s); for servers and other long-running commands use sbox_process_start.`;
  register(
    "sbox_exec",
    {
      annotations: TOOL_META.sbox_exec.annotations,
      description: `${TOOL_META.sbox_exec.description} ${timeoutNote} Output beyond ${limits.outputChars} characters per stream is truncated, keeping the start and the end.`,
      shape: {
        sandboxId: sandboxIdField,
        ...TOOL_META.sbox_exec.inputSchema.shape,
      },
      title: TOOL_META.sbox_exec.title,
    },
    async ({ sandboxId, command, cwd, timeoutMs }, signal) => {
      const { sandbox } = await get(sandboxId, signal);
      const handle = sandbox.commands.run(command, {
        cwd,
        signal,
        timeoutMs: Math.min(
          timeoutMs ?? limits.commandTimeoutMs,
          limits.maxCommandTimeoutMs
        ),
      });
      // Providers that ignore ExecOptions.signal still get killed on abort.
      const detach = killOnAbort(handle, signal);
      let out: { exitCode: number; stdout: string; stderr: string };
      try {
        out = await handle;
      } finally {
        detach();
      }
      const parts = [`exit code: ${out.exitCode}`];
      if (out.stdout) {
        parts.push(
          `stdout:\n${truncateOutput(out.stdout, limits.outputChars)}`
        );
      }
      if (out.stderr) {
        parts.push(
          `stderr:\n${truncateOutput(out.stderr, limits.outputChars)}`
        );
      }
      return { text: parts.join("\n") };
    }
  );

  // ---- files ---------------------------------------------------------------

  register(
    "sbox_fs_write",
    {
      annotations: TOOL_META.sbox_fs_write.annotations,
      description: `${TOOL_META.sbox_fs_write.description} Parent directories must exist.`,
      shape: {
        sandboxId: sandboxIdField,
        ...TOOL_META.sbox_fs_write.inputSchema.shape,
      },
      title: TOOL_META.sbox_fs_write.title,
    },
    async ({ sandboxId, path, content }, signal) => {
      const { sandbox } = await get(sandboxId, signal);
      const res = await runShared(
        sandbox,
        "sbox_fs_write",
        { content, path },
        signal
      );
      return { isError: !res.ok, text: res.text };
    }
  );

  register(
    "sbox_fs_read",
    {
      annotations: TOOL_META.sbox_fs_read.annotations,
      description: `${TOOL_META.sbox_fs_read.description} Files over ${limits.outputChars} characters are truncated; read slices with sbox_exec (e.g. sed -n '1,200p').`,
      shape: {
        sandboxId: sandboxIdField,
        ...TOOL_META.sbox_fs_read.inputSchema.shape,
      },
      title: TOOL_META.sbox_fs_read.title,
    },
    async ({ sandboxId, path }, signal) => {
      const { sandbox } = await get(sandboxId, signal);
      const res = await runShared(sandbox, "sbox_fs_read", { path }, signal);
      return {
        isError: !res.ok,
        text: res.ok
          ? truncateOutput(res.text, limits.outputChars, "head")
          : res.text,
      };
    }
  );

  register(
    "sbox_fs_list",
    {
      annotations: TOOL_META.sbox_fs_list.annotations,
      description: `${TOOL_META.sbox_fs_list.description} Each line is a type marker (d directory, - file, l symlink) and a name.`,
      shape: {
        sandboxId: sandboxIdField,
        ...TOOL_META.sbox_fs_list.inputSchema.shape,
      },
      title: TOOL_META.sbox_fs_list.title,
    },
    async ({ sandboxId, path }, signal) => {
      const { sandbox } = await get(sandboxId, signal);
      const res = await runShared(sandbox, "sbox_fs_list", { path }, signal);
      return {
        isError: !res.ok,
        text: res.ok
          ? truncateOutput(res.text, limits.outputChars, "head")
          : res.text,
      };
    }
  );

  // ---- background processes -------------------------------------------------

  register(
    "sbox_process_start",
    {
      annotations: ANNOTATIONS.exec,
      description:
        "Start a long-running command in the background (a dev server, a watcher, a slow build) and return a processId at once. Read its output with sbox_process_output; stop it with sbox_process_kill.",
      shape: {
        command: z
          .string()
          .min(1)
          .describe("The shell command to start, e.g. 'npm run dev'"),
        cwd: z
          .string()
          .optional()
          .describe("Working directory for the command"),
        sandboxId: sandboxIdField,
      },
      title: "Start background process",
    },
    async ({ sandboxId, command, cwd }, signal) => {
      const h = await get(sandboxId, signal);
      const proc = await h.sandbox.commands.spawn(command, { cwd, signal });
      if (signal.aborted) {
        // The request was cancelled while spawn was in flight and this
        // provider ignores ExecOptions.signal — don't leave a stray process.
        await proc.kill().catch(() => {});
        throw new ToolError("sbox: the request was cancelled");
      }
      const stdout = new TailBuffer(limits.outputChars);
      const stderr = new TailBuffer(limits.outputChars);
      const drain = async (src: AsyncIterable<string>, into: TailBuffer) => {
        for await (const chunk of src) {
          into.push(chunk);
        }
      };
      const state: ProcessState = {
        command,
        id: proc.id,
        process: proc,
        settled: Promise.all([
          drain(proc.stdout, stdout),
          drain(proc.stderr, stderr),
          proc.wait().then((r) => {
            state.exitCode = r.exitCode;
          }),
        ])
          .then(() => {})
          .catch((error: unknown) => {
            state.error = message(error);
          }),
        stderr,
        stdout,
      };
      h.processes.set(proc.id, state);
      return {
        text: `Started process ${proc.id} in sandbox ${sandboxId}.\nprocessId: ${proc.id}`,
      };
    }
  );

  const findProcess = (h: Held, processId: string): ProcessState => {
    const p = h.processes.get(processId);
    if (!p) {
      throw new ToolError(
        `Unknown process "${processId}". Start one with sbox_process_start.`
      );
    }
    return p;
  };

  register(
    "sbox_process_output",
    {
      annotations: { ...ANNOTATIONS.readOnly, idempotentHint: false },
      description: `Return the output a background process wrote since the last call, and whether it is still running. Set waitMs to wait (up to 60 000 ms) for it to exit first. Each stream keeps at most the last ${limits.outputChars} characters between calls.`,
      shape: {
        processId: z
          .string()
          .min(1)
          .describe("Id returned by sbox_process_start"),
        sandboxId: sandboxIdField,
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(60_000)
          .optional()
          .describe(
            "Wait up to this long for the process to exit before reading"
          ),
      },
      title: "Read process output",
    },
    async ({ sandboxId, processId, waitMs }, signal) => {
      const p = findProcess(await get(sandboxId, signal), processId);
      if (waitMs) {
        await Promise.race([p.settled, sleep(waitMs)]);
      }
      const status =
        p.error === undefined
          ? p.exitCode === undefined
            ? "running"
            : `exited with code ${p.exitCode}`
          : `failed: ${p.error}`;
      const out = p.stdout.take();
      const err = p.stderr.take();
      const parts = [`status: ${status}`];
      if (out) {
        parts.push(`stdout:\n${out}`);
      }
      if (err) {
        parts.push(`stderr:\n${err}`);
      }
      if (!(out || err)) {
        parts.push("(no new output)");
      }
      return { text: parts.join("\n") };
    }
  );

  register(
    "sbox_process_kill",
    {
      annotations: ANNOTATIONS.destructive,
      description: "Stop a background process started with sbox_process_start.",
      shape: {
        processId: z
          .string()
          .min(1)
          .describe("Id returned by sbox_process_start"),
        sandboxId: sandboxIdField,
      },
      title: "Stop background process",
    },
    async ({ sandboxId, processId }, signal) => {
      const p = findProcess(await get(sandboxId, signal), processId);
      if (p.exitCode !== undefined) {
        return {
          text: `Process ${processId} already exited with code ${p.exitCode}.`,
        };
      }
      await p.process.kill();
      return { text: `Stopped process ${processId}.` };
    }
  );

  // ---- sbox_expose_port ----------------------------------------------------

  register(
    "sbox_expose_port",
    {
      annotations: TOOL_META.sbox_expose_port.annotations,
      description: `${
        allow.privileged
          ? ""
          : "DISABLED: requires the server to be started with --allow-privileged; calls are denied otherwise. "
      }Expose a port a server inside the sandbox listens on and return its public preview URL. Anyone with the URL can reach it. Private (token-protected) previews are not offered.`,
      shape: {
        port: TOOL_META.sbox_expose_port.inputSchema.shape.port.max(65_535),
        sandboxId: sandboxIdField,
      },
      title: TOOL_META.sbox_expose_port.title,
    },
    async ({ sandboxId, port }, signal) => {
      const { sandbox } = await get(sandboxId, signal);
      if (!sandbox.ports) {
        throw new ToolError(`${sandbox.provider} cannot expose ports`);
      }
      const preview = await sandbox.ports.expose(port, {
        visibility: "public",
      });
      const auth =
        preview.auth ??
        (preview.token ? { type: "header" } : { type: "public" });
      if (auth.type !== "public") {
        await sandbox.ports.unexpose(port).catch(() => {});
        throw new ToolError(
          `${sandbox.provider} only offered a private preview for port ${port}; this server returns public URLs only, so the port was not exposed.`
        );
      }
      return { text: `Port ${port} is public at ${preview.url}` };
    }
  );

  // ---- lifecycle -------------------------------------------------------------

  const runShutdown = (): Promise<void> => {
    shutdown ??= (async () => {
      closed = true;
      const mine = [...held.values()].filter((h) => h.owned);
      held.clear();
      if (!keepAlive && mine.length > 0) {
        // A wedged provider must not hang shutdown: bound the destroys and
        // say which sandboxes may still be running.
        const settled = new Set<string>();
        const destroys = mine.map((h) =>
          Promise.resolve()
            .then(() => h.sandbox.destroy())
            .finally(() => settled.add(h.sandbox.id))
        );
        const timedOut = await Promise.race([
          Promise.allSettled(destroys).then(() => false),
          sleep(limits.shutdownTimeoutMs).then(() => true),
        ]);
        if (timedOut) {
          const stuck = mine
            .filter((h) => !settled.has(h.sandbox.id))
            .map((h) => h.sandbox.id);
          console.error(
            `sbox: shutdown timed out after ${Math.round(
              limits.shutdownTimeoutMs / 1000
            )}s; ${stuck.length} sandbox(es) may still be running: ${stuck.join(", ")}`
          );
        }
      }
      if (ownsClient) {
        await client.dispose().catch(() => {});
      }
    })();
    return shutdown;
  };

  // Transport closed (client went away): clean up the same way.
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the MCP SDK exposes only this callback, not an EventTarget
  server.server.onclose = () => {
    void runShutdown();
  };

  return {
    close: async () => {
      await runShutdown();
      await server.close();
    },
    connect: (transport) => server.connect(transport),
    sandboxIds: () => [...held.keys()],
    server,
    tools: registered,
  };
}
