/**
 * The offline sandbox for this example: `memory()` plus a fake `node` that
 * answers exactly one command, `node summarize.mjs <input> <output>`. Rather
 * than run the script (a memory sandbox has no node, and a model-written
 * command must never reach a host shell), the fake computes the same summary
 * in-process from the uploaded CSV and writes the output file itself. Every
 * other command falls through to memory's mini shell, which is in-process
 * too: it can only touch the sandbox filesystem.
 *
 * A real model must never land here: it only "runs" the one known script.
 * agent.ts refuses a real model without `SBOX_PROVIDER`.
 */
import type {
  CallContext,
  DriverExec,
  DriverHandle,
  ExecOptions,
  OutputEvent,
  SandboxProvider,
} from "sbox-sdk/adapter";
import { memory } from "sbox-sdk/memory";

/** `node summarize.mjs <in> <out>`: the only command this provider fakes. */
const NODE_RUN = /^node (?:\S*\/)?summarize\.mjs\s+(\S+)\s+(\S+)\s*$/u;

interface Summary {
  rows: number;
  totalRevenue: number;
  totalUnits: number;
  revenueByRegion: Record<string, number>;
  topProduct: { name: string; revenue: number };
}

const round = (n: number) => Math.round(n * 100) / 100;

/** The same math as the script the model writes, computed here in-process. */
const summarizeCsv = (csv: string): Summary => {
  const [header = "", ...lines] = csv.trim().split("\n");
  const cols = header.split(",");
  const rows = lines.map((line) => {
    const cells = line.split(",");
    return Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? ""]));
  });
  const revenueByRegion: Record<string, number> = {};
  const revenueByProduct: Record<string, number> = {};
  let totalUnits = 0;
  for (const row of rows) {
    const revenue = Number(row.units) * Number(row.unit_price);
    const region = row.region ?? "";
    const product = row.product ?? "";
    totalUnits += Number(row.units);
    revenueByRegion[region] = (revenueByRegion[region] ?? 0) + revenue;
    revenueByProduct[product] = (revenueByProduct[product] ?? 0) + revenue;
  }
  const rounded = Object.fromEntries(
    Object.entries(revenueByRegion).map(([k, v]) => [k, round(v)])
  );
  const [name = "", revenue = 0] =
    Object.entries(revenueByProduct).toSorted((a, b) => b[1] - a[1])[0] ?? [];
  return {
    revenueByRegion: rounded,
    rows: rows.length,
    topProduct: { name, revenue: round(revenue) },
    totalRevenue: round(
      Object.values(revenueByRegion).reduce((a, b) => a + b, 0)
    ),
    totalUnits,
  };
};

const toEvents = (
  stdout: string,
  stderr: string,
  exitCode: number
): OutputEvent[] => [
  ...(stdout ? [{ data: stdout, type: "stdout" } as const] : []),
  ...(stderr ? [{ data: stderr, type: "stderr" } as const] : []),
  { exitCode, type: "exit" },
];

/** Resolve a sandbox-relative path against the command's cwd. */
const resolvePath = (cwd: string, path: string): string =>
  path.startsWith("/") ? path : `${cwd.replace(/\/+$/u, "")}/${path}`;

const fakeNode = (
  handle: DriverHandle,
  input: string,
  output: string,
  opts: ExecOptions,
  ctx: CallContext
): DriverExec => {
  const events = (async (): Promise<OutputEvent[]> => {
    const cwd = opts.cwd ?? "/";
    try {
      const csv = new TextDecoder().decode(
        await handle.readFile(resolvePath(cwd, input), ctx)
      );
      const summary = summarizeCsv(csv);
      await handle.writeFile(
        resolvePath(cwd, output),
        new TextEncoder().encode(`${JSON.stringify(summary, null, 2)}\n`),
        ctx
      );
      return toEvents(`summarized ${summary.rows} rows\n`, "", 0);
    } catch (error) {
      return toEvents(
        "",
        `node: ${error instanceof Error ? error.message : String(error)}\n`,
        1
      );
    }
  })();
  return {
    kill: () => Promise.resolve(),
    pid: Promise.resolve("0"),
    async *[Symbol.asyncIterator]() {
      yield* await events;
    },
  };
};

export const offlineProvider = (): SandboxProvider => {
  const base = memory();
  const wrap = (handle: DriverHandle): DriverHandle => ({
    ...handle,
    exec: (command, opts, ctx) => {
      const [, input, output] = NODE_RUN.exec(command.trim()) ?? [];
      return input && output
        ? fakeNode(handle, input, output, opts, ctx)
        : handle.exec(command, opts, ctx);
    },
  });
  return {
    ...base,
    connect: async (id, ctx) => wrap(await base.connect(id, ctx)),
    create: async (spec, ctx) => wrap(await base.create(spec, ctx)),
  };
};
