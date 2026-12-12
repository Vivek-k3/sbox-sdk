/**
 * `sbox-sdk/cloud/server` — the protocol half of an sbox gateway. A
 * Web-standard `(Request) => Promise<Response>` handler, so it mounts as-is in
 * a Next.js route handler, Hono, Bun.serve, or a Vercel Function:
 *
 *   // app/api/[...path]/route.ts
 *   const handler = createGatewayHandler({
 *     basePath: "/api",
 *     resolve: async (req, { requires }) => {
 *       const account = await authenticate(req);      // your auth
 *       return router({ candidates: await providersFor(account), requires });
 *     },
 *     onEvent: (e, req) => recordUsage(e, req),       // your analytics
 *   });
 *   export { handler as GET, handler as POST, handler as PUT, handler as DELETE };
 *
 * It is stateless: every request re-resolves the provider and reconnects to the
 * sandbox by id. Auth, key storage, metering and billing belong to the host.
 */
import type {
  CapabilityMap,
  CapabilityName,
} from "../internal/capabilities.js";
import { SandboxError } from "../internal/errors.js";
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  ListFilter,
  OutputEvent,
  ResolvedSandboxSpec,
  SandboxInfo,
  SandboxProvider,
} from "../internal/types.js";
import type {
  RoutePlan,
  RoutePlanEntry,
  RouterProvider,
} from "../router/index.js";
import {
  CUSTOMER_HEADER,
  IDEMPOTENCY_HEADER,
  PROTOCOL_VERSION,
  REQUIRES_HEADER,
  RETRY_AFTER_HEADER,
  RPC_METHODS,
  encode,
  parseCustomerId,
  statusFor,
  stripRaw,
  toWireError,
  wireCapabilities,
  wireFlags,
} from "./protocol.js";
import type {
  ExecRequest,
  PlanRequest,
  RpcMethod,
  RpcRequest,
  SandboxEnvelope,
  SessionInfo,
  StreamFrame,
  WireError,
} from "./protocol.js";

/** What happened, for usage analytics and billing. */
export type GatewayEvent =
  | {
      type: "sandbox.create";
      sandboxId?: string;
      /** The client's `cloud({ customerId })`, when it set one. */
      customerId?: string;
      ok: boolean;
      ms: number;
      error?: string;
    }
  | { type: "sandbox.destroy"; sandboxId: string; ok: boolean; ms: number }
  | {
      type: "exec";
      sandboxId: string;
      background: boolean;
      ok: boolean;
      ms: number;
      exitCode?: number;
    }
  | {
      type: "files.read" | "files.write";
      sandboxId: string;
      bytes: number;
      ok: boolean;
      ms: number;
    }
  | {
      type: "rpc";
      sandboxId: string;
      method: RpcMethod;
      ok: boolean;
      ms: number;
    };

export interface GatewayResolveContext {
  /** Capabilities the client requires; pass them to `router({ requires })`. */
  requires: CapabilityName[];
  /**
   * End-customer the client tagged the request with (`cloud({ customerId })`,
   * the `sbox-customer` header), validated and trimmed. Undefined if untagged.
   */
  customerId?: string;
}

export interface GatewayHandlerOptions {
  /**
   * Authenticate the request and return the provider to serve it (normally a
   * `router()` over the account's providers). Throw a `SandboxError`
   * (`Unauthorized`, `QuotaExceeded`, ...) to reject.
   */
  resolve(
    req: Request,
    ctx: GatewayResolveContext
  ): SandboxProvider | Promise<SandboxProvider>;
  /** Path prefix the handler is mounted under, e.g. "/api". Default "". */
  basePath?: string;
  /** Usage events. Never awaited on the request path; errors are ignored. */
  onEvent?(event: GatewayEvent, req: Request): void | Promise<void>;
  /** Keep event delivery alive past the response (e.g. Vercel `waitUntil`). */
  waitUntil?(promise: Promise<unknown>): void;
  /** Injected into the adapter `CallContext`. Default `globalThis.fetch`. */
  fetch?: typeof fetch;
  /**
   * Rewrite every error message before it leaves the gateway (JSON errors and
   * exec stream error frames). Use it to scrub secrets a provider SDK may echo
   * back, e.g. the credential the request was served with. If it throws, the
   * message is replaced with a generic one.
   */
  redact?(message: string, req: Request): string;
  /**
   * Which dry-run (`POST /v1/plan`) fields reach the client. Every field
   * defaults to `true`: this SDK has nothing to hide. A hosted gateway that
   * routes over upstream providers it doesn't want to expose (their rates,
   * measured latency, cooldown state) sets the ones to hide to `false`:
   *
   *   planFields: { costPerHour: false, latencyMs: false, unhealthy: false }
   *
   * `unhealthy: false` also drops `unhealthyUntil`. The text in `reason`
   * quotes those same numbers, so when any field is hidden the `reason` of
   * each route that would be tried is replaced with its position ("tried
   * #2"). Reasons of excluded routes (a missing capability, a region it
   * doesn't serve) carry none of them and are kept. Every reason and the
   * plan's error message also go through `redact`.
   */
  planFields?: {
    costPerHour?: boolean;
    latencyMs?: boolean;
    unhealthy?: boolean;
  };
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response =>
  new Response(encode(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });

/** `Retry-After` (whole seconds) for an error that asked callers to wait. */
function retryAfterHeaders(err: unknown): Record<string, string> {
  const ms = err instanceof SandboxError ? err.retryAfterMs : undefined;
  return ms !== undefined && Number.isFinite(ms) && ms >= 0
    ? { [RETRY_AFTER_HEADER]: String(Math.ceil(ms / 1000)) }
    : {};
}

/** The gateway's `redact`, with its fail-closed fallback. */
function redactText(
  opts: GatewayHandlerOptions,
  req: Request
): (message: string) => string {
  return (message) => {
    if (!opts.redact) {
      return message;
    }
    try {
      return opts.redact(message, req);
    } catch {
      return "gateway error";
    }
  };
}

function redacted(
  opts: GatewayHandlerOptions,
  req: Request
): (err: unknown) => WireError {
  const text = redactText(opts, req);
  return (err) => {
    const error = toWireError(err);
    error.message = text(error.message);
    return error;
  };
}

/**
 * What a plan may show a client: every free-text reason redacted, and the
 * fields `planFields` hides removed (together with the reasons that quote them).
 */
function sanitizePlan(
  plan: RoutePlan,
  opts: GatewayHandlerOptions,
  req: Request
): RoutePlan {
  const text = redactText(opts, req);
  const show = {
    costPerHour: opts.planFields?.costPerHour !== false,
    latencyMs: opts.planFields?.latencyMs !== false,
    unhealthy: opts.planFields?.unhealthy !== false,
  };
  const hidesAny = !(show.costPerHour && show.latencyMs && show.unhealthy);
  let tried = 0;
  const order = plan.order.map((e): RoutePlanEntry => {
    const {
      costPerHour,
      latencyMs,
      unhealthy,
      unhealthyUntil,
      excluded,
      reason,
      ...rest
    } = e;
    if (excluded) {
      return {
        ...rest,
        excluded: { reason: text(excluded.reason) },
        reason: text(reason),
        ...(show.costPerHour && costPerHour !== undefined
          ? { costPerHour }
          : {}),
      };
    }
    tried += 1;
    return {
      ...rest,
      reason: text(hidesAny ? `tried #${tried}` : reason),
      ...(show.costPerHour && costPerHour !== undefined ? { costPerHour } : {}),
      ...(show.latencyMs && latencyMs !== undefined ? { latencyMs } : {}),
      ...(show.unhealthy && unhealthy !== undefined
        ? { unhealthy, unhealthyUntil }
        : {}),
    };
  });
  return plan.error
    ? {
        error: { code: plan.error.code, message: text(plan.error.message) },
        order,
      }
    : { order };
}

/** RPC methods `h` actually implements (see `SandboxEnvelope.methods`). */
function methodsOf(h: DriverHandle): RpcMethod[] {
  return (Object.keys(RPC_METHODS) as RpcMethod[]).filter(
    (m) => typeof h[m] === "function"
  );
}

/**
 * Info for a sandbox that now exists. If `getInfo` fails, fall back to what
 * the handle knows so the caller still gets the id (and can destroy it)
 * rather than an error that leaks a running VM.
 */
async function infoAfterCreate(
  h: DriverHandle,
  provider: SandboxProvider,
  ctx: CallContext
): Promise<SandboxInfo> {
  try {
    return stripRaw(await h.getInfo(ctx));
  } catch {
    return {
      id: h.id,
      metadata: {},
      name: h.name,
      provider: provider.name,
      raw: undefined,
      state: "unknown",
    };
  }
}

function bad(message: string): SandboxError {
  return new SandboxError("Validation", message, { provider: "gateway" });
}

export function createGatewayHandler(
  opts: GatewayHandlerOptions
): (req: Request) => Promise<Response> {
  const base = (opts.basePath ?? "").replace(/\/$/, "");
  const fetchImpl = opts.fetch ?? globalThis.fetch;

  return async (req: Request): Promise<Response> => {
    const wireError = redacted(opts, req);
    const emit = (event: GatewayEvent): void => {
      if (!opts.onEvent) {
        return;
      }
      const p = Promise.resolve()
        .then(() => opts.onEvent!(event, req))
        .catch(() => undefined);
      opts.waitUntil?.(p);
    };

    try {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(`${base}/v1/`)) {
        throw new SandboxError("NotFound", `no route ${url.pathname}`, {
          provider: "gateway",
        });
      }
      const parts = url.pathname
        .slice(base.length + "/v1/".length)
        .split("/")
        .map((p) => decodeURIComponent(p));

      const requires = (req.headers.get(REQUIRES_HEADER) ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as CapabilityName[];
      const customerId = parseCustomerId(req.headers.get(CUSTOMER_HEADER));
      const provider = await opts.resolve(req, { customerId, requires });
      const caps: CapabilityMap = wireCapabilities(provider.capabilities);

      const ctx = (idempotencyKey?: string): CallContext => ({
        attempt: 1,
        fetch: fetchImpl,
        idempotencyKey,
        signal: req.signal,
      });

      const method = req.method.toUpperCase();
      const [root, id, sub, subId] = parts;

      // ---- session -------------------------------------------------------
      if (root === "session" && method === "POST") {
        const info: SessionInfo = {
          capabilities: caps,
          flags: wireFlags(provider.flags),
          plan: typeof (provider as RouterProvider).plan === "function",
          protocol: PROTOCOL_VERSION,
          routes: (provider as { routes?: string[] }).routes,
        };
        return json(info);
      }

      // ---- plan (dry run of create) ---------------------------------------
      if (root === "plan" && method === "POST") {
        const plan = (provider as RouterProvider).plan;
        if (typeof plan !== "function") {
          throw new SandboxError(
            "NotSupported",
            "plan: the gateway's provider is not a router",
            { provider: "gateway" }
          );
        }
        const { spec } = (await req.json()) as PlanRequest;
        const result = await plan.call(provider, spec ?? {});
        return json(sanitizePlan(result, opts, req));
      }

      if (root !== "sandboxes") {
        throw new SandboxError("NotFound", `no route ${url.pathname}`, {
          provider: "gateway",
        });
      }

      // ---- collection ----------------------------------------------------
      if (id === undefined) {
        if (method === "POST") {
          const { spec } = (await req.json()) as { spec: ResolvedSandboxSpec };
          const started = Date.now();
          try {
            const handle = await provider.create(
              spec ?? {},
              ctx(req.headers.get(IDEMPOTENCY_HEADER) ?? undefined)
            );
            const info = await infoAfterCreate(handle, provider, ctx());
            emit({
              customerId,
              ms: Date.now() - started,
              ok: true,
              sandboxId: handle.id,
              type: "sandbox.create",
            });
            const body: SandboxEnvelope = { info, methods: methodsOf(handle) };
            return json(body, 201);
          } catch (error) {
            emit({
              customerId,
              error: toWireError(error).code,
              ms: Date.now() - started,
              ok: false,
              type: "sandbox.create",
            });
            throw error;
          }
        }
        if (method === "GET") {
          if (caps.list === "unsupported" || !provider.list) {
            throw new SandboxError("NotSupported", "list is not supported", {
              provider: "gateway",
            });
          }
          const raw = url.searchParams.get("filter");
          const filter = raw ? (JSON.parse(raw) as ListFilter) : undefined;
          const items = [];
          for await (const i of provider.list(filter, ctx())) {
            items.push(i);
          }
          return json({ items: stripRaw(items) });
        }
        throw bad(`method ${method} not allowed on /sandboxes`);
      }

      const handle = await provider.connect(id, ctx());

      // ---- one sandbox ---------------------------------------------------
      if (sub === undefined) {
        if (method === "GET") {
          const body: SandboxEnvelope = {
            info: stripRaw(await handle.getInfo(ctx())),
            methods: methodsOf(handle),
          };
          return json(body);
        }
        if (method === "DELETE") {
          const started = Date.now();
          let ok = false;
          try {
            await handle.destroy(ctx());
            ok = true;
          } finally {
            emit({
              ms: Date.now() - started,
              ok,
              sandboxId: id,
              type: "sandbox.destroy",
            });
          }
          return new Response(null, { status: 204 });
        }
      }

      if (sub === "exec" && method === "POST") {
        const body = (await req.json()) as ExecRequest;
        return streamExec(
          handle.exec(body.cmd, body.opts ?? {}, ctx()),
          { background: false, sandboxId: id },
          emit,
          wireError
        );
      }

      if (sub === "processes") {
        if (caps.background === "unsupported" || !handle.spawn) {
          throw new SandboxError("NotSupported", "background processes", {
            provider: "gateway",
          });
        }
        if (method === "POST" && subId === undefined) {
          const body = (await req.json()) as ExecRequest;
          const proc = await handle.spawn(body.cmd, body.opts ?? {}, ctx());
          return streamExec(
            proc,
            { background: true, processId: proc.id, sandboxId: id },
            emit,
            wireError
          );
        }
        if (method === "GET" && subId !== undefined) {
          if (!handle.connectProcess) {
            throw new SandboxError("NotSupported", "connectProcess", {
              provider: "gateway",
            });
          }
          const proc = await handle.connectProcess(subId, ctx());
          return streamExec(
            proc,
            { background: true, processId: proc.id, sandboxId: id },
            emit,
            wireError,
            false
          );
        }
      }

      if (sub === "files") {
        const path = url.searchParams.get("path");
        if (!path) {
          throw bad("missing ?path=");
        }
        const started = Date.now();
        if (method === "GET") {
          const bytes = await handle.readFile(path, ctx());
          emit({
            bytes: bytes.byteLength,
            ms: Date.now() - started,
            ok: true,
            sandboxId: id,
            type: "files.read",
          });
          return new Response(bytes as BodyInit, {
            headers: { "content-type": "application/octet-stream" },
          });
        }
        if (method === "PUT") {
          const bytes = new Uint8Array(await req.arrayBuffer());
          await handle.writeFile(path, bytes, ctx());
          emit({
            bytes: bytes.byteLength,
            ms: Date.now() - started,
            ok: true,
            sandboxId: id,
            type: "files.write",
          });
          return new Response(null, { status: 204 });
        }
      }

      if (sub === "rpc" && method === "POST") {
        const { method: m, args } = (await req.json()) as RpcRequest;
        if (!Object.hasOwn(RPC_METHODS, m)) {
          throw bad(`unknown rpc method '${String(m)}'`);
        }
        const cap = RPC_METHODS[m];
        const fn = handle[m] as ((...a: unknown[]) => unknown) | undefined;
        if ((cap && caps[cap] === "unsupported") || typeof fn !== "function") {
          throw new SandboxError("NotSupported", m, { provider: "gateway" });
        }
        const started = Date.now();
        let ok = false;
        try {
          let result = await fn.apply(handle, [...(args ?? []), ctx()]);
          if (m === "fork") {
            // Handles can't cross the wire: return the forks' infos. A
            // failing getInfo must not lose the other forks' ids.
            result = await Promise.all(
              (result as DriverHandle[]).map((h) =>
                infoAfterCreate(h, provider, ctx())
              )
            );
          }
          ok = true;
          return json({ result: stripRaw(result) ?? null });
        } finally {
          emit({
            method: m,
            ms: Date.now() - started,
            ok,
            sandboxId: id,
            type: "rpc",
          });
        }
      }

      throw new SandboxError("NotFound", `no route ${method} ${url.pathname}`, {
        provider: "gateway",
      });
    } catch (error) {
      const wire = wireError(error);
      return json(
        { error: wire },
        statusFor(wire.code),
        retryAfterHeaders(error)
      );
    }
  };
}

/**
 * Stream an exec as NDJSON. A client disconnect kills a foreground exec; a
 * background process keeps running (reattach via GET /processes/:pid).
 */
function streamExec(
  ex: DriverExec & { id?: string },
  meta: { sandboxId: string; background: boolean; processId?: string },
  emit: (e: GatewayEvent) => void,
  wireError: (err: unknown) => WireError,
  record = true
): Response {
  const enc = new TextEncoder();
  const started = Date.now();
  let exitCode: number | undefined;
  let finished = false;
  const done = (ok: boolean): void => {
    if (finished) {
      return;
    }
    finished = true;
    if (record) {
      emit({
        background: meta.background,
        exitCode,
        ms: Date.now() - started,
        ok,
        sandboxId: meta.sandboxId,
        type: "exec",
      });
    }
  };
  // Pull-paced: frames are read from the provider only as fast as the client
  // consumes them, so a stalled reader can't buffer unbounded output here.
  let it: AsyncIterator<OutputEvent> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async cancel() {
      done(false);
      if (!meta.background) {
        await ex.kill().catch(() => undefined);
      }
    },
    async pull(controller) {
      const send = (frame: StreamFrame): void => {
        controller.enqueue(enc.encode(`${encode(frame)}\n`));
      };
      try {
        if (!it) {
          const pid = await ex.pid.catch(() => "");
          it = ex[Symbol.asyncIterator]();
          send({ id: meta.processId, pid, type: "start" });
          return;
        }
        const r = await it.next();
        if (finished) {
          return; // cancelled while waiting
        }
        if (!r.done) {
          if (r.value.type === "exit") {
            exitCode = r.value.exitCode;
          }
          send(r.value);
          return;
        }
        done(true);
      } catch (error) {
        if (finished) {
          return;
        }
        send({ error: wireError(error), type: "error" });
        done(false);
      }
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/x-ndjson",
    },
  });
}
