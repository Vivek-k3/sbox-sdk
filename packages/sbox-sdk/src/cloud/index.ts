/**
 * `sbox-sdk/cloud` — one API key, every provider. A client adapter for an sbox
 * gateway: provider keys, routing rules and analytics live in the gateway; your
 * code holds a single key.
 *
 *   import { cloud } from "sbox-sdk/cloud";
 *
 *   const client = createSandboxClient({
 *     provider: await cloud({ apiKey: process.env.SBOX_API_KEY, requires: ["snapshot"] }),
 *   });
 *
 * `cloud()` is async: it asks the gateway which capabilities your account's
 * routes share (honouring `requires`), so the sandbox API you get is exactly
 * what the gateway can serve. Previews are provider URLs and are not proxied.
 */
import type { CapabilityName } from "../internal/capabilities.js";
import { SandboxError, parseRetryAfter } from "../internal/errors.js";
import { AsyncQueue } from "../internal/stream.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  DriverProcess,
  ExecOptions,
  OutputEvent,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
  SnapshotRef,
} from "../internal/types.js";
import type { RoutePlan, RouterCaps } from "../router/index.js";
import {
  CUSTOMER_HEADER,
  IDEMPOTENCY_HEADER,
  PROTOCOL_VERSION,
  REQUIRES_HEADER,
  RETRY_AFTER_HEADER,
  RPC_METHODS,
  decode,
  encode,
  fromWireError,
  parseCustomerId,
  readNdjson,
} from "./protocol.js";
import type {
  ExecRequest,
  RpcMethod,
  SandboxEnvelope,
  SessionInfo,
  StreamFrame,
  WireError,
} from "./protocol.js";

export * from "./protocol.js";

export interface CloudOptions<Req extends CapabilityName = never> {
  /** Gateway API key. Default: `process.env.SBOX_API_KEY`. */
  apiKey?: string;
  /**
   * Gateway origin (+ mount path). Default: `process.env.SBOX_BASE_URL`, else
   * the hosted gateway at `https://api.sbox-sdk.dev`.
   */
  baseUrl?: string;
  /** Capabilities every route must provide (same semantics as `router`). */
  requires?: readonly Req[];
  /**
   * Your end-customer this client acts for, e.g. a user or org id. The gateway
   * tags sandboxes created through this client with it, so cost can be broken
   * down per customer. Sent as the `sbox-customer` header; up to 128 printable
   * ASCII characters. Create one client per customer to tag each separately.
   */
  customerId?: string;
  /** Injectable transport. Default `globalThis.fetch`. */
  fetch?: typeof fetch;
}

export interface CloudProvider<
  Req extends CapabilityName = never,
> extends SandboxProvider<RouterCaps<Req>, undefined> {
  /** Route names the gateway reported for this account. */
  readonly routes?: readonly string[];
  /**
   * Dry run: ask the gateway which routes a create with `spec` would try, in
   * order, and why. Creates nothing. Throws `NotSupported` on gateways that
   * predate `/v1/plan`.
   *
   * Optional on the interface so existing hand-written `CloudProvider`
   * implementations still type-check; `cloud()` always returns a
   * {@link PlanningCloudProvider}, where it is present.
   */
  plan?(
    spec?: ResolvedSandboxSpec,
    opts?: { signal?: AbortSignal }
  ): Promise<RoutePlan>;
}

/** What `cloud()` returns: a {@link CloudProvider} whose `plan()` exists. */
export type PlanningCloudProvider<Req extends CapabilityName = never> =
  CloudProvider<Req> & Required<Pick<CloudProvider<Req>, "plan">>;

const NAME = "cloud";

/**
 * A gateway older than `/v1/plan` answers the unknown path with
 * `NotFound: no route <path>/v1/plan` (this SDK's handler), or with a bare 404
 * that isn't a protocol error body (a framework's own not-found). Any other
 * `NotFound`, e.g. one the gateway's `resolve` threw, is a real error and must
 * reach the caller as it is.
 */
function isUnknownPlanEndpoint(error: unknown): boolean {
  if (!(error instanceof SandboxError)) {
    return false;
  }
  if (error.code === "NotFound") {
    return /\bno route \S*\/v1\/plan\s*$/.test(error.message);
  }
  return error.code === "Provider" && error.status === 404;
}

/** The hosted sbox gateway. */
export const DEFAULT_BASE_URL = "https://api.sbox-sdk.dev";

function env(key: string): string | undefined {
  return (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env?.[key];
}

function stripCtx(args: unknown[]): unknown[] {
  return args.slice(0, -1);
}

function execBody(cmd: string, opts: ExecOptions): ExecRequest {
  return {
    cmd,
    opts: {
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      user: opts.user,
    },
  };
}

export async function cloud<const Req extends CapabilityName = never>(
  opts: CloudOptions<Req> = {}
): Promise<PlanningCloudProvider<Req>> {
  const apiKey = opts.apiKey ?? env("SBOX_API_KEY");
  const baseUrl = (
    opts.baseUrl ??
    env("SBOX_BASE_URL") ??
    DEFAULT_BASE_URL
  ).replace(/\/$/, "");
  if (!apiKey) {
    throw new SandboxError(
      "Unauthorized",
      "missing API key: pass `apiKey` or set SBOX_API_KEY",
      { provider: NAME }
    );
  }
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const requires = (opts.requires ?? []).join(",");
  const customerId = parseCustomerId(opts.customerId);

  const request = async (
    method: string,
    path: string,
    init: {
      json?: unknown;
      body?: BodyInit;
      signal?: AbortSignal;
      idempotencyKey?: string;
    } = {}
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${apiKey}`,
      [REQUIRES_HEADER]: requires,
    };
    if (customerId) {
      headers[CUSTOMER_HEADER] = customerId;
    }
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (init.idempotencyKey) {
      headers[IDEMPOTENCY_HEADER] = init.idempotencyKey;
    }
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}/v1${path}`, {
        body: init.json === undefined ? init.body : encode(init.json),
        headers,
        method,
        signal: init.signal,
      });
    } catch (error) {
      throw SandboxError.wrap(error, NAME);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let wire: WireError | undefined;
      try {
        wire = decode<{ error?: WireError }>(text).error;
      } catch {
        // not a protocol error body
      }
      const retryAfter = res.headers.get(RETRY_AFTER_HEADER);
      throw wire
        ? fromWireError({ status: res.status, ...wire }, retryAfter)
        : new SandboxError("Provider", `gateway HTTP ${res.status}`, {
            provider: NAME,
            retryAfterMs: parseRetryAfter(retryAfter),
            status: res.status,
          });
    }
    return res;
  };

  const getJson = async <T>(res: Response): Promise<T> =>
    decode<T>(await res.text());

  // ---- session: learn what this account's routes can do -----------------
  const session = await getJson<SessionInfo>(
    await request("POST", "/session", { json: {} })
  );
  if (session.protocol !== PROTOCOL_VERSION) {
    throw new SandboxError(
      "Validation",
      `gateway speaks protocol v${session.protocol}; this SDK speaks v${PROTOCOL_VERSION}`,
      { provider: NAME }
    );
  }
  const caps = session.capabilities;
  const has = (cap: CapabilityName | null): boolean =>
    cap === null || caps[cap] !== "unsupported";
  // The gateway may mask a capability the routes have but the wire can't
  // carry (pty, stdin, ...): `requires` must hold for what we can serve.
  const missing = (opts.requires ?? []).filter((c) => !has(c));
  if (missing.length > 0) {
    throw new SandboxError(
      "Validation",
      `the gateway cannot serve required capabilities [${missing.join(", ")}]`,
      { provider: NAME }
    );
  }

  const asInfo = (i: SandboxInfo): SandboxInfo => ({
    ...i,
    provider: NAME,
    raw: undefined,
  });
  const asSnap = (s: SnapshotRef): SnapshotRef => ({
    ...s,
    provider: NAME,
    raw: undefined,
  });
  const sbPath = (id: string): string => `/sandboxes/${encodeURIComponent(id)}`;

  /**
   * Turn an NDJSON exec response into a DriverExec. Reading starts eagerly so
   * `pid` resolves without anyone iterating.
   */
  const streamExec = (
    open: (signal: AbortSignal) => Promise<Response>,
    ctxSignal: AbortSignal | undefined,
    kill: (abort: () => void, signal?: string) => Promise<void>
  ): { exec: DriverExec; started: Promise<{ pid: string; id?: string }> } => {
    const ac = new AbortController();
    const onAbort = (): void => ac.abort(ctxSignal?.reason);
    if (ctxSignal?.aborted) {
      onAbort();
    } else {
      ctxSignal?.addEventListener("abort", onAbort, { once: true });
    }
    const q = new AsyncQueue<OutputEvent>();
    let resolveStart!: (v: { pid: string; id?: string }) => void;
    let rejectStart!: (e: unknown) => void;
    const started = new Promise<{ pid: string; id?: string }>((res, rej) => {
      resolveStart = res;
      rejectStart = rej;
    });
    started.catch(() => undefined);
    void (async () => {
      try {
        ac.signal.throwIfAborted();
        const res = await open(ac.signal);
        let exited = false;
        for await (const frame of readNdjson<StreamFrame>(
          res.body!,
          ac.signal
        )) {
          if (frame.type === "start") {
            resolveStart({ id: frame.id, pid: frame.pid });
          } else if (frame.type === "error") {
            throw fromWireError(frame.error);
          } else {
            exited ||= frame.type === "exit";
            q.push(frame);
          }
        }
        // A clean end without `exit` is a cut connection, unless we hung up.
        if (!exited && !ac.signal.aborted) {
          throw new SandboxError("Provider", "exec stream ended without exit", {
            provider: NAME,
          });
        }
        q.close();
        rejectStart(
          new SandboxError("Provider", "stream ended before start", {
            provider: NAME,
          })
        );
      } catch (error) {
        const err = SandboxError.wrap(error, NAME);
        rejectStart(err);
        q.fail(err);
      } finally {
        ctxSignal?.removeEventListener("abort", onAbort);
      }
    })();
    const pid = started.then((s) => s.pid);
    pid.catch(() => undefined); // awaiters still see the rejection
    const exec: DriverExec = {
      [Symbol.asyncIterator]: () => q.iterator(),
      kill: (signal?: string) => kill(() => ac.abort(), signal),
      pid,
    };
    return { exec, started };
  };

  const buildHandle = (
    info: SandboxInfo,
    methods?: readonly RpcMethod[]
  ): DriverHandle<undefined> => {
    const id = info.id;
    const rpc = async (
      method: RpcMethod,
      args: unknown[],
      ctx: CallContext
    ): Promise<unknown> => {
      const res = await request("POST", `${sbPath(id)}/rpc`, {
        json: { args, method },
        signal: ctx.signal,
      });
      return (await getJson<{ result: unknown }>(res)).result;
    };

    const killVia =
      (processId: () => Promise<string | undefined>) =>
      async (abort: () => void, signal?: string): Promise<void> => {
        const pid = await processId().catch(() => undefined);
        if (pid) {
          // The gateway leaves background processes running when the stream
          // drops, so hanging up alone would not kill anything.
          if (!has("killProcess")) {
            throw new SandboxError(
              "NotSupported",
              "killing a background process needs the killProcess capability",
              { provider: NAME }
            );
          }
          await rpc("killProcess", [pid, signal], {
            attempt: 1,
            fetch: fetchImpl,
          });
        }
        abort();
      };

    const handle: Record<string, unknown> = {
      destroy: async (ctx: CallContext) => {
        await request("DELETE", sbPath(id), { signal: ctx.signal });
      },
      exec: (cmd: string, o: ExecOptions, ctx: CallContext): DriverExec =>
        streamExec(
          (signal) =>
            request("POST", `${sbPath(id)}/exec`, {
              json: execBody(cmd, o),
              signal,
            }),
          ctx.signal,
          async (abort) => abort()
        ).exec,
      getInfo: async (ctx: CallContext) =>
        asInfo((await rpc("getInfo", [], ctx)) as SandboxInfo),
      id,
      name: info.name,
      raw: undefined,
      readFile: async (path: string, ctx: CallContext) => {
        const res = await request(
          "GET",
          `${sbPath(id)}/files?path=${encodeURIComponent(path)}`,
          { signal: ctx.signal }
        );
        return new Uint8Array(await res.arrayBuffer());
      },
      writeFile: async (path: string, data: Uint8Array, ctx: CallContext) => {
        await request(
          "PUT",
          `${sbPath(id)}/files?path=${encodeURIComponent(path)}`,
          { body: data as BodyInit, signal: ctx.signal }
        );
      },
    };

    // RPC-backed optional methods, present exactly when the cap allows them.
    for (const [m, cap] of Object.entries(RPC_METHODS) as [
      RpcMethod,
      CapabilityName | null,
    ][]) {
      if (m === "getInfo" || !has(cap)) {
        continue;
      }
      // Omit what the routed sandbox lacks, so the core's exec fallbacks
      // (files.list via `ls`, ...) kick in instead of a gateway NotSupported.
      if (methods && !methods.includes(m)) {
        continue;
      }
      if (m === "resume" && !has("pause") && !has("stop")) {
        continue;
      }
      handle[m] = async (...args: unknown[]) => {
        const ctx = args.at(-1) as CallContext;
        const result = await rpc(m, stripCtx(args), ctx);
        switch (m) {
          case "fork": {
            return (result as SandboxInfo[]).map((i) =>
              buildHandle(asInfo(i), methods)
            );
          }
          case "snapshot": {
            return asSnap(result as SnapshotRef);
          }
          case "listSnapshots": {
            return (result as SnapshotRef[]).map(asSnap);
          }
          default: {
            return result ?? undefined;
          }
        }
      };
    }

    if (has("background")) {
      const proc = async (
        open: (signal: AbortSignal) => Promise<Response>,
        ctx: CallContext
      ): Promise<DriverProcess> => {
        const { exec, started } = streamExec(open, ctx.signal, (abort, sig) =>
          killVia(() => started.then((st) => st.id ?? st.pid))(abort, sig)
        );
        const s = await started;
        return Object.assign(exec, { id: s.id ?? s.pid });
      };
      handle.spawn = (cmd: string, o: ExecOptions, ctx: CallContext) =>
        proc(
          (signal) =>
            request("POST", `${sbPath(id)}/processes`, {
              json: execBody(cmd, o),
              signal,
            }),
          ctx
        );
      handle.connectProcess = (pid: string, ctx: CallContext) =>
        proc(
          (signal) =>
            request(
              "GET",
              `${sbPath(id)}/processes/${encodeURIComponent(pid)}`,
              { signal }
            ),
          ctx
        );
    }

    return handle as unknown as DriverHandle<undefined>;
  };

  const provider: PlanningCloudProvider<Req> = {
    capabilities: caps as RouterCaps<Req>,
    // ExecRequest carries no stdin, so the core must always pipe it in.
    flags: { ...session.flags, stdinNative: false },
    name: NAME,
    routes: session.routes,

    async create(spec: ResolvedSandboxSpec, ctx: CallContext) {
      // Signals and callbacks can't cross the wire.
      const { signal: _signal, ...wireSpec } = spec;
      const res = await request("POST", "/sandboxes", {
        idempotencyKey: spec.idempotencyKey ?? ctx.idempotencyKey,
        json: { spec: wireSpec },
        signal: ctx.signal,
      });
      const { info, methods } = await getJson<SandboxEnvelope>(res);
      return buildHandle(asInfo(info), methods);
    },

    async plan(spec: ResolvedSandboxSpec = {}, o = {}) {
      const { signal: _signal, ...wireSpec } = spec;
      try {
        const res = await request("POST", "/plan", {
          json: { spec: wireSpec },
          signal: o.signal,
        });
        return await getJson<RoutePlan>(res);
      } catch (error) {
        if (isUnknownPlanEndpoint(error)) {
          throw new SandboxError(
            "NotSupported",
            "this gateway does not support plan()",
            { provider: NAME }
          );
        }
        throw error;
      }
    },

    async connect(id: string, ctx: CallContext) {
      const res = await request("GET", sbPath(id), { signal: ctx.signal });
      const { info, methods } = await getJson<SandboxEnvelope>(res);
      return buildHandle(asInfo(info), methods);
    },

    async verify(ctx: CallContext) {
      await request("POST", "/session", { json: {}, signal: ctx.signal });
      return { account: session.routes?.join(",") };
    },
  };

  if (has("list")) {
    provider.list = async function* list(filter, ctx) {
      const q = filter ? `?filter=${encodeURIComponent(encode(filter))}` : "";
      const res = await request("GET", `/sandboxes${q}`, {
        signal: ctx.signal,
      });
      const { items } = await getJson<{ items: SandboxInfo[] }>(res);
      for (const i of items) {
        yield asInfo(i);
      }
    };
  }

  return provider;
}
