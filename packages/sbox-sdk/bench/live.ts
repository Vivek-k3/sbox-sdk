/**
 * `pnpm bench:live` — small, bounded live benchmark against real providers.
 *
 * The in-process harness (`bench/index.ts`) never touches a provider. This
 * script complements it: for each provider whose credentials are in the
 * environment it times a short lifecycle (create -> exec -> destroy) three
 * ways, interleaved so drift hits all three equally:
 *
 *   direct    createSandboxClient({ provider })
 *   routed    createSandboxClient({ provider: router({ candidates: [provider] }) })
 *   failover  router([failing A (fast 503), provider B]) with an idempotencyKey,
 *             so the create fails on A and succeeds on B (time-to-success on B)
 *
 * Safety properties:
 *   - Credentials come only from environment variables. They are never
 *     printed, and any env secret that shows up in an error message is
 *     replaced with `[redacted]` before it is logged or written.
 *   - Every sandbox is tagged `sbox-bench=<runId>` and destroyed in a
 *     `finally`. After each provider (also on error or Ctrl-C) a sweep lists
 *     the account, destroys only sandboxes whose tag equals this run id, and
 *     re-lists. Untagged sandboxes and other runs' sandboxes are never touched.
 *   - Only counts are reported for cleanup. Sandbox ids are never written.
 *   - `--dry-run` prints the plan and creates nothing.
 *   - A run whose TOTAL planned sandboxes (across every provider that will
 *     run) exceed MAX_SANDBOXES_WITHOUT_YES is refused unless `--yes` is
 *     passed, because every sandbox is real and billable. `--warmup` is also
 *     capped at MAX_WARMUP, with or without `--yes`. See `live-guard.ts`.
 *
 * Flags: --providers e2b,daytona,modal,vercel  --iterations N (default 8)
 *        --warmup N (default 1, max 5)  --out FILE  --run-id ID
 *        --dry-run  --yes  --sweep-only (needs an explicit --run-id)
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { daytona } from "../src/daytona/index.js";
import { e2b } from "../src/e2b/index.js";
import { createSandboxClient } from "../src/internal/client.js";
import { SandboxError } from "../src/internal/errors.js";
import type { SandboxClient, SandboxProvider } from "../src/internal/types.js";
import { memory } from "../src/memory/index.js";
import { modal } from "../src/modal/index.js";
import { routeOf, router } from "../src/router/index.js";
import { vercel } from "../src/vercel/index.js";
import { benchEnv, failingCreate, nowMs, summarize } from "./harness.js";
import type { OpStats } from "./harness.js";
import {
  MAX_SANDBOXES_WITHOUT_YES,
  MAX_WARMUP,
  assertWarmupWithinCap,
  overCostGuard,
  refusalMessage,
  sandboxesPerProvider,
} from "./live-guard.js";

type Mode = "direct" | "routed" | "failover";
const MODES: readonly Mode[] = ["direct", "routed", "failover"];
type Op = "create" | "exec" | "destroy";

const TAG_KEY = "sbox-bench";
const MAX_CONSECUTIVE_FAILURES = 3;
/** Run ids end up in provider metadata, so keep them plain. */
const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,62}$/;
/** Every env var this script can read a credential from. */
const SECRET_ENV = [
  "DAYTONA_API_KEY",
  "E2B_API_KEY",
  "MODAL_TOKEN_ID",
  "MODAL_TOKEN_SECRET",
  "VERCEL_OIDC_TOKEN",
  "VERCEL_TOKEN",
] as const;

let interrupted = false;
/** A function, so loop conditions see updates made by the SIGINT handler. */
const isInterrupted = (): boolean => interrupted;

interface Factory {
  env: readonly string[];
  /** True if the credentials this provider needs are present. */
  ready: () => boolean;
  make: () => SandboxProvider;
}

const FACTORIES: Record<string, Factory> = {
  daytona: {
    env: ["DAYTONA_API_KEY"],
    make: () =>
      daytona({
        apiKey: process.env.DAYTONA_API_KEY,
        target: process.env.DAYTONA_TARGET,
      }),
    ready: () => !!process.env.DAYTONA_API_KEY,
  },
  e2b: {
    env: ["E2B_API_KEY"],
    make: () =>
      e2b({ allowPublicTraffic: false, apiKey: process.env.E2B_API_KEY }),
    ready: () => !!process.env.E2B_API_KEY,
  },
  modal: {
    env: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"],
    make: () =>
      modal({
        appName: process.env.MODAL_APP_NAME ?? "sbox-sdk-live",
        tokenId: process.env.MODAL_TOKEN_ID,
        tokenSecret: process.env.MODAL_TOKEN_SECRET,
      }),
    ready: () =>
      !!process.env.MODAL_TOKEN_ID && !!process.env.MODAL_TOKEN_SECRET,
  },
  vercel: {
    env: [
      "VERCEL_OIDC_TOKEN (or VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID)",
    ],
    make: () =>
      vercel({
        projectId: process.env.VERCEL_PROJECT_ID,
        teamId: process.env.VERCEL_TEAM_ID,
        token: process.env.VERCEL_TOKEN,
      }),
    ready: () =>
      !!process.env.VERCEL_OIDC_TOKEN ||
      (!!process.env.VERCEL_TOKEN &&
        !!process.env.VERCEL_TEAM_ID &&
        !!process.env.VERCEL_PROJECT_ID),
  },
};

interface Options {
  providers: string[];
  iterations: number;
  warmup: number;
  out?: string;
  runId: string;
  /** Only list + destroy sandboxes tagged with --run-id; create nothing. */
  sweepOnly: boolean;
  /** Print the plan and exit without touching any provider. */
  dryRun: boolean;
  /** Acknowledge the cost of more than MAX_SANDBOXES_WITHOUT_YES sandboxes. */
  yes: boolean;
  /** True when --run-id was passed rather than generated. */
  runIdExplicit: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const o: Options = {
    dryRun: false,
    iterations: 8,
    providers: Object.keys(FACTORIES),
    runId: `bench-${Date.now().toString(36)}`,
    runIdExplicit: false,
    sweepOnly: false,
    warmup: 1,
    yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    const int = (min: number) => {
      const raw = next();
      const n = Number(raw);
      if (raw === undefined || !Number.isInteger(n) || n < min) {
        throw new Error(`${arg} expects an integer >= ${min}, got ${raw}`);
      }
      return n;
    };
    switch (arg) {
      case "--":
        break;
      case "--providers":
        o.providers = String(next())
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--iterations":
        o.iterations = int(1);
        break;
      case "--warmup":
        o.warmup = int(0);
        break;
      case "--out":
        o.out = String(next());
        break;
      case "--run-id":
        o.runId = String(next());
        o.runIdExplicit = true;
        break;
      case "--sweep-only":
        o.sweepOnly = true;
        break;
      case "--dry-run":
        o.dryRun = true;
        break;
      case "--yes":
        o.yes = true;
        break;
      default:
        throw new Error(`unknown flag: ${arg}`);
    }
  }
  for (const p of o.providers) {
    if (!FACTORIES[p]) {
      throw new Error(`unknown provider: ${p}`);
    }
  }
  if (!RUN_ID_PATTERN.test(o.runId)) {
    throw new Error(
      `--run-id must match ${RUN_ID_PATTERN} (letters, digits, '.', '_', '-'; 3 to 63 chars)`
    );
  }
  if (o.sweepOnly && !o.runIdExplicit) {
    throw new Error(
      "--sweep-only needs an explicit --run-id (a generated id matches nothing)"
    );
  }
  assertWarmupWithinCap(o.warmup);
  return o;
}

/** Selected providers whose credentials are present, so they will really run. */
const runnableProviders = (o: Options): string[] =>
  o.providers.filter((name) => FACTORIES[name]!.ready());

/** Cost guard for the whole run: total sandboxes across runnable providers. */
const overGuard = (o: Options): boolean =>
  overCostGuard(o, runnableProviders(o).length);

function printPlan(o: Options): void {
  const lines = [
    "[bench:live] dry run: no provider will be contacted and nothing will be created",
    `  run id:        ${o.runId} (sandbox tag ${TAG_KEY}=${o.runId})`,
    `  mode:          ${o.sweepOnly ? "sweep only (list, then destroy sandboxes with this tag)" : "benchmark"}`,
    `  iterations:    ${o.iterations} per provider, warmup ${o.warmup}`,
    `  output file:   ${o.out ?? "(none, summary printed only)"}`,
  ];
  let total = 0;
  for (const name of o.providers) {
    const f = FACTORIES[name]!;
    if (f.ready()) {
      const n = o.sweepOnly ? 0 : sandboxesPerProvider(o);
      total += n;
      lines.push(
        `  ${name.padEnd(8)} ready (credentials present), would create ${n} sandboxes`
      );
    } else {
      lines.push(
        `  ${name.padEnd(8)} would be skipped, missing env: ${f.env.join(", ")}`
      );
    }
  }
  lines.push(
    `  total:         ${total} sandboxes (real and billable; each is destroyed right after use, with a 10 minute max-age backstop)`,
    `  cost guard:    ${
      overGuard(o)
        ? `a real run would be REFUSED: ${total} total sandboxes > ${MAX_SANDBOXES_WITHOUT_YES} needs --yes`
        : `a real run would be accepted (limit without --yes is ${MAX_SANDBOXES_WITHOUT_YES} total sandboxes, warmup max ${MAX_WARMUP})`
    }`,
    "  cleanup:       after each provider, sweep destroys only sandboxes tagged with this run id"
  );
  console.log(lines.join("\n"));
}

interface Failure {
  mode: Mode;
  iteration: number;
  stage: string;
  code: string;
  message: string;
}

interface ProviderResult {
  provider: string;
  skipped?: string;
  verified?: boolean;
  warmup: number;
  iterationsRequested: number;
  samples: Record<Mode, Record<Op, number[]>>;
  summary: Record<Mode, Record<Op, OpStats>>;
  /** Per-op median of (routed - direct) and (failover - direct) in ms. */
  deltaP50Ms: {
    routedMinusDirect: Record<Op, number>;
    failoverMinusDirect: { create: number };
  };
  failoverServedByB: { ok: number; total: number };
  failures: Failure[];
  sandboxesCreated: number;
  cleanup?: {
    taggedFoundAfterRun: number;
    destroyedInSweep: number;
    /** null when the final list could not be confirmed. */
    taggedRemaining: number | null;
    /** Sandboxes visible to this account, tagged or not (never touched). */
    accountTotalListed: number;
    listError?: string;
  };
  startedAt: string;
  wallMs: number;
}

const emptySamples = (): Record<Op, number[]> => ({
  create: [],
  destroy: [],
  exec: [],
});

/** Replace any credential value from the environment with a placeholder. */
function redact(text: string): string {
  let out = text;
  for (const name of SECRET_ENV) {
    const value = process.env[name];
    if (value && value.length >= 6) {
      out = out.replaceAll(value, "[redacted]");
    }
  }
  return out;
}

function errInfo(e: unknown): { code: string; message: string } {
  const code = e instanceof SandboxError ? e.code : "Unknown";
  // Redact before truncating so a cut-off credential cannot slip through.
  const message = redact(e instanceof Error ? e.message : String(e))
    .replaceAll(/\s+/g, " ")
    .slice(0, 200);
  return { code, message };
}

function median(xs: readonly number[]): number {
  return summarize(xs).p50;
}

async function sweep(
  client: SandboxClient,
  runId: string
): Promise<NonNullable<ProviderResult["cleanup"]>> {
  const out = {
    accountTotalListed: 0,
    destroyedInSweep: 0,
    taggedFoundAfterRun: 0,
    taggedRemaining: null,
  } as unknown as NonNullable<ProviderResult["cleanup"]>;
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Retry transient network errors (this runs from a laptop over the WAN). */
  const retry = async <T>(fn: () => Promise<T>, tries = 4): Promise<T> => {
    let last: unknown;
    for (let i = 0; i < tries; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        await pause(1500 * (i + 1));
      }
    }
    throw last instanceof Error ? last : new Error(String(last));
  };
  const list = () =>
    retry(async () => {
      const all: { id: string; tagged: boolean }[] = [];
      for await (const info of client.list({ limit: 200 })) {
        all.push({ id: info.id, tagged: info.metadata?.[TAG_KEY] === runId });
      }
      return all;
    });
  try {
    const first = await list();
    out.accountTotalListed = first.length;
    const tagged = first.filter((s) => s.tagged);
    out.taggedFoundAfterRun = tagged.length;
    for (const s of tagged) {
      try {
        await retry(async () => (await client.connect(s.id)).destroy());
        out.destroyedInSweep++;
      } catch {
        // still counted via the re-list below
      }
    }
    // Some providers tear down asynchronously; give them a moment.
    await pause(3000);
    // `null` means "could not confirm", never a silent 0.
    out.taggedRemaining = (await list()).filter((s) => s.tagged).length;
  } catch (e) {
    out.listError = errInfo(e).message;
  }
  return out;
}

async function benchProvider(
  name: string,
  opts: Options
): Promise<ProviderResult> {
  const t0 = nowMs();
  const result: ProviderResult = {
    deltaP50Ms: {
      failoverMinusDirect: { create: Number.NaN },
      routedMinusDirect: {
        create: Number.NaN,
        destroy: Number.NaN,
        exec: Number.NaN,
      },
    },
    failoverServedByB: { ok: 0, total: 0 },
    failures: [],
    iterationsRequested: opts.iterations,
    provider: name,
    sandboxesCreated: 0,
    samples: {
      direct: emptySamples(),
      failover: emptySamples(),
      routed: emptySamples(),
    },
    startedAt: new Date().toISOString(),
    summary: {} as ProviderResult["summary"],
    wallMs: 0,
    warmup: opts.warmup,
  };
  const factory = FACTORIES[name]!;
  if (!factory.ready()) {
    result.skipped = `missing env: ${factory.env.join(", ")}`;
    return result;
  }
  const provider = factory.make();
  const clientOpts = { retry: { retries: 0 }, telemetry: false } as const;
  const direct = createSandboxClient({ provider, ...clientOpts });
  const routed = createSandboxClient({
    provider: router({ candidates: [{ name, provider }] }),
    ...clientOpts,
  });
  const failA = failingCreate(memory(), "fast-5xx", { hangMs: 0, name: "a" });
  const failover = createSandboxClient({
    provider: router({
      candidates: [failA.provider, { name, provider }],
      failover: "safe",
      unhealthyAfter: Number.MAX_SAFE_INTEGER,
    }),
    ...clientOpts,
  });
  const clients: Record<Mode, SandboxClient> = { direct, failover, routed };

  if (opts.sweepOnly) {
    result.cleanup = await sweep(direct, opts.runId);
    await direct.dispose();
    return result;
  }

  try {
    const v = await direct.verify();
    result.verified = v.ok;
    if (!v.ok) {
      result.skipped = "verify() failed";
      return result;
    }
  } catch (e) {
    result.verified = false;
    result.skipped = `verify() threw: ${errInfo(e).message}`;
    return result;
  }

  const spec = (extra: object = {}) => ({
    lifecycle: { maxAgeMs: 10 * 60_000 },
    // No `size`/`resources`: each provider's default is its entry tier, and
    // some plans (E2B without resizable templates) reject explicit sizing.
    metadata: { [TAG_KEY]: opts.runId },
    ...extra,
  });

  /** One lifecycle. Returns false if the create failed. */
  const lifecycle = async (
    mode: Mode,
    iteration: number,
    record: boolean
  ): Promise<boolean> => {
    const s = result.samples[mode];
    let stage = "create";
    const t = nowMs();
    let sb;
    try {
      sb = await clients[mode].create(
        mode === "failover"
          ? spec({ idempotencyKey: `bench-${opts.runId}-${iteration}` })
          : spec()
      );
    } catch (e) {
      if (record) {
        result.failures.push({ iteration, mode, stage, ...errInfo(e) });
      }
      return false;
    }
    // From here on a sandbox exists. Everything below, including the
    // bookkeeping, sits inside the try so the finally always destroys it.
    try {
      const createMs = nowMs() - t;
      result.sandboxesCreated++;
      if (record) {
        s.create.push(createMs);
      }
      if (mode === "failover" && record) {
        result.failoverServedByB.total++;
        if (routeOf(sb)?.route === name) {
          result.failoverServedByB.ok++;
        }
      }
      stage = "exec";
      const te = nowMs();
      const r = await sb.commands.run("echo bench");
      if (record && r.exitCode === 0) {
        s.exec.push(nowMs() - te);
      }
    } catch (e) {
      if (record) {
        result.failures.push({ iteration, mode, stage, ...errInfo(e) });
      }
    } finally {
      stage = "destroy";
      try {
        const td = nowMs();
        await sb.destroy();
        if (record) {
          s.destroy.push(nowMs() - td);
        }
      } catch (e) {
        if (record) {
          result.failures.push({ iteration, mode, stage, ...errInfo(e) });
        }
        // The timed destroy failed (usually a transient network error). Retry
        // untimed so the sandbox does not leak; the failure above still counts.
        for (let k = 0; k < 3; k++) {
          try {
            await new Promise((r) => setTimeout(r, 1500 * (k + 1)));
            await sb.destroy();
            break;
          } catch {
            // the post-run sweep is the backstop
          }
        }
      }
    }
    return true;
  };

  try {
    // Unmeasured warmup: connection setup, auth, first-create caches (image
    // pulls on Modal/Daytona, etc.). Direct path only, so no mode is favoured.
    for (let i = 0; i < opts.warmup && !isInterrupted(); i++) {
      console.log(`[bench:live] ${name}: warmup ${i + 1}/${opts.warmup}`);
      await lifecycle("direct", -1 - i, false);
    }

    let consecutive = 0;
    for (let i = 0; i < opts.iterations && !isInterrupted(); i++) {
      // Rotate the starting mode so no mode is always first in an iteration.
      const order = [...MODES.slice(i % 3), ...MODES.slice(0, i % 3)];
      for (const mode of order) {
        if (interrupted) {
          break;
        }
        console.log(
          `[bench:live] ${name}: iter ${i + 1}/${opts.iterations} ${mode}`
        );
        const ok = await lifecycle(mode, i, true);
        consecutive = ok ? 0 : consecutive + 1;
        if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
          break;
        }
      }
      if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
        console.log(
          `[bench:live] ${name}: aborting after repeated create failures`
        );
        break;
      }
    }
    if (interrupted) {
      result.skipped = "interrupted, partial results";
    }

    for (const mode of MODES) {
      result.summary[mode] = {
        create: summarize(result.samples[mode].create),
        destroy: summarize(result.samples[mode].destroy),
        exec: summarize(result.samples[mode].exec),
      };
    }
    const d = result.samples.direct;
    const r = result.samples.routed;
    result.deltaP50Ms.routedMinusDirect = {
      create: median(r.create) - median(d.create),
      destroy: median(r.destroy) - median(d.destroy),
      exec: median(r.exec) - median(d.exec),
    };
    result.deltaP50Ms.failoverMinusDirect = {
      create: median(result.samples.failover.create) - median(d.create),
    };
  } finally {
    // Runs on success, on a thrown error and after Ctrl-C. Destroys only
    // sandboxes carrying this run's tag.
    result.cleanup = await sweep(direct, opts.runId);
    await direct.dispose();
    result.wallMs = nowMs() - t0;
  }
  return result;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.dryRun) {
    printPlan(opts);
    return;
  }
  if (overGuard(opts)) {
    throw new Error(refusalMessage(opts, runnableProviders(opts).length));
  }
  // First Ctrl-C stops after the current lifecycle, then the sweep runs.
  // A second one exits immediately; the max-age backstop and a later
  // `--sweep-only --run-id <id>` clean up whatever is left.
  process.on("SIGINT", () => {
    if (interrupted) {
      console.log(
        `[bench:live] second interrupt, exiting. Run with --sweep-only --run-id ${opts.runId} to clean up.`
      );
      process.exit(130);
    }
    interrupted = true;
    console.log(
      "[bench:live] interrupt received, finishing the current sandbox and cleaning up (Ctrl-C again to force quit)"
    );
  });
  const env = benchEnv();
  const providers: ProviderResult[] = [];
  console.log(
    `[bench:live] run id ${opts.runId}, tag ${TAG_KEY}=${opts.runId}, ${opts.iterations} iterations, warmup ${opts.warmup}`
  );
  for (const p of opts.providers) {
    if (interrupted) {
      break;
    }
    console.log(`[bench:live] === ${p}`);
    try {
      providers.push(await benchProvider(p, opts));
    } catch (e) {
      providers.push({
        provider: p,
        skipped: `crashed: ${errInfo(e).message}`,
      } as ProviderResult);
    }
    const last = providers.at(-1)!;
    console.log(
      `[bench:live] ${p}: ${last.skipped ?? "done"}; created=${last.sandboxesCreated ?? 0} cleanup=${JSON.stringify(last.cleanup ?? {})}`
    );
  }
  const out = {
    meta: {
      ...env,
      iterations: opts.iterations,
      kind: "live",
      runId: opts.runId,
      size: "provider default",
      warmup: opts.warmup,
    },
    providers,
  };
  const json = `${JSON.stringify(out, null, 2)}\n`;
  if (opts.out) {
    await mkdir(path.dirname(path.resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, json);
    console.log(`[bench:live] wrote ${opts.out}`);
  }
  console.log(
    JSON.stringify(
      out.providers.map((p) => ({
        cleanup: p.cleanup,
        delta: p.deltaP50Ms,
        provider: p.provider,
        skipped: p.skipped,
        summary: p.summary,
      })),
      null,
      2
    )
  );
}

await main().catch((e: unknown) => {
  console.error(`[bench:live] fatal: ${errInfo(e).message}`);
  process.exitCode = 1;
});
