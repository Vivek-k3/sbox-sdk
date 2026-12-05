"use client";

import { motion, useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DotMatrix, scramble } from "./dots";
import {
  ROUTE_GEO,
  keyring,
  lifecycle,
  routeMark,
  routeState,
  transfer,
} from "./paints";
import { DOT_FIELD, Readout } from "./readout";
import type { Line } from "./readout";
import { LIVE, LIVE_COUNT, PROVIDER_ICONS } from "./shared";
import { Sign } from "./sign";
import { Band, Body, Btn, Command, DOTO, Label, Title, useReduced } from "./ui";

/* The SDK site: six bands, each one display and a line of copy. */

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
          One TypeScript SDK for {LIVE_COUNT} sandbox providers. Write it once,
          run it on any of them.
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
          Every adapter passes the same conformance suite, so moving providers
          is a two-line diff.
        </Body>
      </div>
      <pre className="flex items-center overflow-x-auto border-t border-[#1c1c20] px-6 py-10 font-mono text-[12px] leading-[1.9] sm:text-[13px] lg:border-t-0 lg:px-10 lg:py-16">
        <code className="block w-max min-w-full">
          {CODE.map(([line, hot], i) => (
            <div
              className={
                hot
                  ? "-mx-3 border-l-2 border-[#3d66f5] bg-[#3d66f5]/[0.07] px-3 text-[#ededef]"
                  : "text-[#6b6b75]"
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
        <Title lines={[`${LIVE_COUNT} providers.`, "One shape."]} />
        <Body className="lg:justify-self-end">
          Cloud VMs, local Docker and an in-memory fake for tests. Anything a
          provider can&apos;t do is a compile error, not a surprise.
        </Body>
      </div>
      <div className="grid grid-cols-4 border-t border-[#1c1c20] md:grid-cols-8">
        {LIVE.map((p, i) => {
          const Icon = PROVIDER_ICONS[p.id];
          return (
            <motion.a
              className="group relative flex h-[104px] flex-col items-center justify-center gap-3 border-r border-b border-[#1c1c20] text-[#6b6b75] transition-colors hover:text-[#ededef]"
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

const CELLS = [
  {
    body: "Buffered or streamed. A non-zero exit comes back as a result, not a throw.",
    label: "Commands output",
    lines: [
      ["$ npm test", "cmd"],
      ["exit 0, 42 passed", "ok"],
      ["$ python train.py", "cmd"],
      ["streaming stdout", "dim"],
    ] as Line[],
    title: "Run commands",
  },
  {
    body: "Read and write files with web-standard bodies, in and out of the sandbox.",
    label: "Files moving into a sandbox",
    paint: transfer,
    title: "Move files",
  },
  {
    body: "Pause when idle, resume on traffic, reconnect by id after your app restarts.",
    label: "Sandbox lifecycle states",
    paint: lifecycle(5),
    states: ["created", "running", "paused", "running", "destroyed"],
    title: "Control the lifecycle",
  },
];

export const Capabilities = () => (
  <Band id="features">
    <div className="grid md:grid-cols-3">
      {CELLS.map((c, i) => (
        <div
          className={`flex flex-col ${i ? "border-t border-[#1c1c20] md:border-t-0 md:border-l" : ""}`}
          key={c.title}
        >
          <div className="relative">
            {c.lines ? (
              <Readout
                className="h-[200px]"
                lines={c.lines}
                size="text-[19px]"
              />
            ) : c.paint ? (
              <DotMatrix
                className="h-[200px]"
                label={c.label}
                paint={c.paint}
                pitch={5}
              />
            ) : null}
            {c.states ? (
              <div className="absolute inset-x-0 bottom-6 font-mono text-[10.5px] text-[#5a5a63] md:max-lg:hidden">
                {c.states.map((s, k) => (
                  <span
                    className="absolute -translate-x-1/2"
                    // biome-ignore lint/suspicious/noArrayIndexKey: running repeats
                    key={k}
                    style={{
                      left: `${10 + (80 * k) / (c.states.length - 1)}%`,
                    }}
                  >
                    {s}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
            <h3 className="text-[17px] font-medium tracking-[-0.01em]">
              {c.title}
            </h3>
            <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
              {c.body}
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
          Tool adapters for the AI SDK, Mastra, OpenAI Agents, Anthropic and
          LangChain, with one approval policy across all of them.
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
    <DotMatrix
      className="h-[260px] sm:h-[320px]"
      label="Many provider keys go into a vault and one key comes out"
      paint={keyring}
      still={5440}
      pitch={7}
    />
    <div className="flex flex-col items-start gap-6 border-t border-[#1c1c20] px-6 py-12 lg:flex-row lg:items-end lg:justify-between lg:px-12">
      <div>
        <Title lines={["One key for all of them."]} />
        <Body className="mt-5">
          sbox cloud holds your provider keys and gives your code one. Routing,
          failover and budgets come with it.
        </Body>
      </div>
      <Btn href="/cloud">Explore sbox cloud</Btn>
    </div>
  </Band>
);

export const Cta = () => (
  <Band>
    <Sign msg="npm install sbox-sdk" />
    <div className="flex flex-wrap items-center justify-center gap-3 border-t border-[#1c1c20] px-6 py-10">
      <Command cmd="npm i sbox-sdk" />
      <Btn href="/general/overview" primary>
        Read the docs
      </Btn>
      <Btn href="https://github.com/vivek-k3/sbox-sdk">GitHub</Btn>
    </div>
  </Band>
);
