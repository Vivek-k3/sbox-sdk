"use client";

import { motion, useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DotMatrix, scramble } from "./dots";
import { REQUEST_ACCESS, SpendBoard } from "./home";
import { ROUTE_GEO, routeMark, routeState } from "./paints";
import { DOT_FIELD, Readout } from "./readout";
import type { Line } from "./readout";
import { LIVE, LIVE_COUNT, PROVIDER_ICONS } from "./shared";
import { Sign } from "./sign";
import { Band, Body, Btn, Command, DOTO, Label, Title, useReduced } from "./ui";

/*
 * The homepage, SDK first: one API for every sandbox provider, then the four
 * pillars (portable, reliable, agent-ready, production), the providers, the
 * agent tools and sbox cloud.
 */

const ROUTED = [
  "e2b",
  "modal",
  "vercel",
  "daytona",
  "docker",
  "fly",
  "northflank",
  "cloudflare",
  "blaxel",
  "railway",
  "memory",
  "tensorlake",
];

const SWAPS = ["e2b", "modal", "vercel", "daytona", "docker", "memory"];

/** Provider names at the three ends, in step with the pulse on the canvas. */
const RouteLabels = () => {
  const reduce = useReduced();
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(performance.now());
    if (reduce) {
      return;
    }
    const id = setInterval(() => setNow(performance.now()), 60);
    return () => clearInterval(id);
  }, [reduce]);
  const { ends, n, pick, u } = routeState(ROUTED, now);
  return ROUTE_GEO.ends.map((f, k) => {
    const live = k === pick;
    const name =
      live && !reduce
        ? scramble(ends[k], Math.min(1, u / 0.3), n * 7 + k)
        : ends[k];
    return (
      <span
        aria-hidden
        className={`${DOTO} pointer-events-none absolute -translate-y-1/2 text-[clamp(22px,2.4vw,34px)] font-[800] transition-colors duration-300 ${live && u > 0.68 ? "text-[#ededef]" : live ? "text-[#8da8ff]" : "text-[#4a5682]"}`}
        // biome-ignore lint/suspicious/noArrayIndexKey: three fixed ends
        key={k}
        style={{
          left: `calc(${ROUTE_GEO.ex * 100}% + 30px)`,
          top: `${f * 100}%`,
        }}
      >
        {now ? name : ""}
      </span>
    );
  });
};

export const Hero = ({ version }: { version: string }) => (
  <Band className="border-t-0">
    <div className="grid lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
      <div className="flex flex-col justify-center border-[#1c1c20] px-6 pt-16 pb-12 lg:border-r lg:px-12 lg:py-24">
        <Title as="h1" lines={["One API.", "Every sandbox."]} />
        <Body className="mt-7 text-[17px]">
          One TypeScript API for every sandbox provider. Swap providers in one
          line; route and fail over between them.
        </Body>
        <div className="mt-9 flex flex-wrap gap-3">
          <Command cmd="npm i sbox-sdk" />
          <Btn href="/general/overview" primary>
            Read the docs
          </Btn>
        </div>
      </div>
      <div className="relative h-[340px] border-t border-[#1c1c20] sm:h-[420px] lg:h-auto lg:min-h-[560px] lg:border-t-0">
        <DotMatrix
          className="absolute inset-0"
          label="Your code routed through sbox to a sandbox provider"
          paint={routeMark(ROUTED)}
          pitch={7}
        />
        <RouteLabels />
        <Label className="absolute bottom-4 left-5">your code</Label>
        <Label className="absolute right-5 bottom-4">any provider</Label>
      </div>
    </div>
    <div className="grid grid-cols-3 border-t border-[#1c1c20]">
      {(
        [
          [String(LIVE_COUNT), "providers"],
          ["1", "import to switch"],
          [`v${version}`, "MIT licensed"],
        ] as const
      ).map(([big, small], i) => (
        <div
          className={`px-6 py-7 lg:px-12 ${i ? "border-l border-[#1c1c20]" : ""}`}
          key={small}
        >
          <p
            className={`${DOTO} text-[clamp(28px,3.4vw,46px)] leading-none font-[800] text-[#ededef]`}
          >
            {big}
          </p>
          <Label className="mt-3 block">{small}</Label>
        </div>
      ))}
    </div>
  </Band>
);

const CODE: [string, boolean][] = [
  ['import { createSandboxClient } from "sbox-sdk";', false],
  ['import { e2b } from "sbox-sdk/e2b";', true],
  ["", false],
  ["const client = createSandboxClient({ provider: e2b() });", true],
  ["const sandbox = await client.create();", false],
  ["", false],
  ['const res = await sandbox.commands.run("npm test");', false],
  ['await sandbox.files.write("/tmp/out.json", data);', false],
  ["await sandbox.destroy();", false],
];

const LONGEST = Math.max(...SWAPS.map((n) => n.length));

/** The import path, with the provider part changing. DOM text, so it stays crisp. */
const ImportSign = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.3 });
  const reduce = useReduced();
  const [t, setT] = useState(0);
  useEffect(() => {
    if (reduce || !inView) {
      return;
    }
    const t0 = performance.now() - t;
    const id = setInterval(() => setT(performance.now() - t0), 50);
    return () => clearInterval(id);
    // biome-ignore lint/correctness/useExhaustiveDependencies: resume from the last t
  }, [inView, reduce]);
  const CYCLE = 2400;
  const n = Math.floor(t / CYCLE);
  const u = (t % CYCLE) / CYCLE;
  const name = reduce
    ? SWAPS[0]
    : scramble(SWAPS[n % SWAPS.length], Math.min(1, u / 0.28), n * 3);
  return (
    <div
      aria-label={`sbox-sdk/${SWAPS[n % SWAPS.length]}`}
      className="flex h-[150px] items-center justify-center overflow-hidden border-t border-[#1c1c20] sm:h-[220px] lg:h-[260px]"
      ref={ref}
      role="img"
      style={DOT_FIELD}
    >
      <p
        aria-hidden
        className={`${DOTO} text-[clamp(26px,7.2vw,92px)] leading-none font-[800] whitespace-pre`}
        style={{ width: `${9 + LONGEST + 1}ch` }}
      >
        <span className="text-[#5a5a66]">sbox-sdk/</span>
        <span className="text-[#5b80ff] [text-shadow:0_0_22px_rgba(61,102,245,0.55)]">
          {name}
        </span>
        <span
          className={`text-[#ededef] ${reduce || Math.floor(t / 420) % 2 === 0 ? "" : "opacity-0"}`}
        >
          █
        </span>
      </p>
    </div>
  );
};

export const Swap = () => (
  <Band id="swap">
    <div className="grid lg:grid-cols-2">
      <div className="border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Title lines={["Change one import.", "Keep the rest."]} />
        <Body className="mt-6">
          Change the import. Commands, files and lifecycle calls stay the same,
          because every adapter passes the same conformance suite.
        </Body>
      </div>
      <pre className="flex items-center overflow-x-auto border-t border-[#1c1c20] px-6 py-10 font-mono text-[12px] leading-[1.9] sm:text-[13px] lg:border-t-0 lg:px-10 lg:py-16">
        <code className="block w-max min-w-full">
          {CODE.map(([line, hot], i) => (
            <div
              className={
                hot
                  ? "-mx-3 border-l-2 border-[#3d66f5] bg-[#3d66f5]/[0.07] px-3 text-[#ededef]"
                  : "text-[#8a8a94]"
              }
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed snippet
              key={i}
            >
              {line || " "}
            </div>
          ))}
        </code>
      </pre>
    </div>
    <ImportSign />
  </Band>
);

export const Providers = () => {
  const reduce = useReduced();
  return (
    <Band id="providers">
      <div className="grid gap-6 px-6 py-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:px-12 lg:py-16">
        <Title lines={["Every provider.", "One shape."]} />
        <Body className="lg:justify-self-end">
          Cloud VMs, local Docker and an in-memory fake for tests. Unsupported
          namespaces are undefined; check can() and the namespace before use.
        </Body>
      </div>
      <div className="grid grid-cols-4 border-t border-[#1c1c20] md:grid-cols-8">
        {LIVE.map((p, i) => {
          const Icon = PROVIDER_ICONS[p.id];
          return (
            <motion.a
              className="group relative flex h-[104px] flex-col items-center justify-center gap-3 border-r border-b border-[#1c1c20] text-[#8a8a94] transition-colors hover:text-[#ededef]"
              href={`/adapters/${p.id}`}
              initial={{ opacity: 0 }}
              key={p.id}
              transition={
                reduce
                  ? { duration: 0 }
                  : {
                      delay: (i % 8) * 0.05 + Math.floor(i / 8) * 0.08,
                      duration: 0.35,
                    }
              }
              viewport={{ amount: 0.4, once: true }}
              whileInView={{ opacity: reduce ? 1 : [0, 1, 0.3, 1] }}
            >
              <span
                aria-hidden
                className="absolute inset-0 opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                style={{
                  backgroundImage:
                    "radial-gradient(rgba(61,102,245,0.35) 1.3px, transparent 1.6px)",
                  backgroundSize: "8px 8px",
                }}
              />
              <span className="relative opacity-60 grayscale transition duration-300 group-hover:opacity-100 group-hover:grayscale-0">
                {Icon ? <Icon className="size-6" /> : null}
              </span>
              <span className="relative px-1 text-center font-mono text-[10px] leading-tight sm:text-[11px]">
                {p.name}
              </span>
            </motion.a>
          );
        })}
      </div>
    </Band>
  );
};

const PILLARS: { body: string; lines: Line[]; title: string }[] = [
  {
    body: `${LIVE_COUNT} providers behind one API. Every adapter passes the same conformance suite, so you can move when you want to.`,
    lines: [
      ["e2b       pass", "ok"],
      ["daytona   pass", "ok"],
      ["docker    pass", "ok"],
      ["memory    pass", "ok"],
    ],
    title: "Portable",
  },
  {
    body: "router() picks a provider by capability, cost or your own strategy. It fails over only when a retry is safe: no sandbox was created, or you passed an idempotency key.",
    lines: [
      ["e2b       down", "fault"],
      ["retry     safe", "dim"],
      ["daytona   ok", "ok"],
    ],
    title: "Reliable",
  },
  {
    body: "Typed tools for the Vercel AI SDK, Mastra, OpenAI Agents, Anthropic and LangChain, with an approval policy. An MCP server is coming.",
    lines: [
      ["agent     run", "cmd"],
      ["policy    ask", "warn"],
      ["you       approve", "ok"],
    ],
    title: "Agent-ready",
  },
  {
    body: "sbox cloud gives you one key. Provider keys are encrypted server-side, routing and failover run on the server, and usage and spend controls work per workspace, project, key and end-customer.",
    lines: [
      ["SBOX_API_KEY", "cmd"],
      ["keys      encrypted", "ok"],
      ["spend     tracked", "ok"],
    ],
    title: "Production",
  },
];

// Rules between cells: one column, then two, then four.
const PILLAR_RULES = [
  "",
  "border-t md:border-t-0 md:border-l",
  "border-t lg:border-t-0 lg:border-l",
  "border-t md:border-l lg:border-t-0",
];

export const Pillars = () => (
  <Band id="why">
    <div className="grid md:grid-cols-2 lg:grid-cols-4">
      {PILLARS.map((p, i) => (
        <div
          className={`flex flex-col border-[#1c1c20] ${PILLAR_RULES[i]}`}
          key={p.title}
        >
          <Readout className="h-[170px]" lines={p.lines} size="text-[17px]" />
          <div className="flex-1 border-t border-[#1c1c20] px-6 py-7">
            <h3 className="text-[17px] font-medium tracking-[-0.01em]">
              {p.title}
            </h3>
            <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
              {p.body}
            </p>
          </div>
        </div>
      ))}
    </div>
  </Band>
);

export const Agents = () => (
  <Band id="agents">
    <div className="grid lg:grid-cols-2">
      <div className="border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Title lines={["Hand it to", "your agent."]} />
        <Body className="mt-6">
          Typed tool sets for the Vercel AI SDK, Mastra, OpenAI Agents,
          Anthropic and LangChain, with one approval policy across all of them.
          An MCP server for Claude Code, Cursor and Codex is coming.
        </Body>
        <Command className="mt-8" cmd="npx skills add vivek-k3/sbox-sdk" />
      </div>
      <Readout
        className="min-h-[300px] border-t border-[#1c1c20] lg:border-t-0"
        lines={[
          ["agent  run: npm test", "cmd"],
          ["policy ask", "warn"],
          ["you    approve", "ok"],
          ["sbox   exit 0", "ok"],
        ]}
        size="text-[clamp(20px,2.2vw,30px)]"
      />
    </div>
  </Band>
);

export const CloudTeaser = () => (
  <Band id="cloud">
    <div className="grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <div className="flex flex-col justify-center border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Label>sbox cloud</Label>
        <Title className="mt-4" lines={["One key.", "Every provider."]} />
        <Body className="mt-6">
          One key for every sandbox provider, with routing, failover and usage
          in one place. Set spend controls per workspace, project, key and
          end-customer. Bring your own provider keys; each provider bills you
          directly.
        </Body>
        <div className="mt-8 flex flex-wrap gap-3">
          <Btn href={REQUEST_ACCESS} primary>
            Request access
          </Btn>
          <Btn href="/cloud">Explore sbox cloud</Btn>
        </div>
        <p className="mt-5 text-[13.5px] text-[#8a8a94]">
          Invite-only for now. Per-customer caps and signed webhooks are on Pro.
        </p>
      </div>
      <div className="border-t border-[#1c1c20] lg:border-t-0">
        <SpendBoard />
      </div>
    </div>
    <div className="grid grid-cols-3 border-t border-[#1c1c20]">
      {(
        [
          ["Free", "plan to start"],
          ["$29", "Pro, per workspace, per month"],
          ["BYOK", "providers bill you directly"],
        ] as const
      ).map(([big, small], i) => (
        <div
          className={`px-6 py-7 lg:px-12 ${i ? "border-l border-[#1c1c20]" : ""}`}
          key={small}
        >
          <p
            className={`${DOTO} text-[clamp(28px,3.4vw,46px)] leading-none font-[800] text-[#ededef]`}
          >
            {big}
          </p>
          <Label className="mt-3 block">{small}</Label>
        </div>
      ))}
    </div>
  </Band>
);

export const Cta = () => (
  <Band>
    <Sign msg="npm i sbox-sdk" />
    <div className="flex flex-wrap items-center justify-center gap-3 border-t border-[#1c1c20] px-6 py-10">
      <Command cmd="npm i sbox-sdk" />
      <Btn href="/general/overview" primary>
        Read the docs
      </Btn>
      <Btn href={REQUEST_ACCESS}>Request access for cloud</Btn>
    </div>
  </Band>
);
