"use client";

import { motion, useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { scramble } from "./dots";
import { DOT_FIELD, Readout } from "./readout";
import { LIVE, LIVE_COUNT, PROVIDER_ICONS } from "./shared";
import { Band, Body, Btn, Command, DOTO, Title, useReduced } from "./ui";

/*
 * The open-source SDK, one section on the homepage: the unified API, the
 * providers behind it and the agent tools. Free, MIT licensed, bring your own
 * provider keys.
 */

const SWAPS = ["e2b", "modal", "vercel", "daytona", "docker", "memory"];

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
  <Band id="sdk">
    <div className="grid lg:grid-cols-2">
      <div className="border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Title lines={["The SDK is free.", "And open source."]} />
        <Body className="mt-6">
          sbox-sdk is one TypeScript API for {LIVE_COUNT} sandbox providers,
          with routing and failover between them. Change one import to switch.
          Run commands, move files and control the lifecycle (pause, resume,
          reconnect) the same way on every provider. We never sell you compute:
          bring your own keys, and each provider bills you directly.
        </Body>
        <div className="mt-8 flex flex-wrap gap-3">
          <span className="flex flex-col items-start gap-1.5">
            <Command cmd="pnpm add sbox-sdk" />
            <span className="font-mono text-[11px] text-[#8a8a94]">
              npm: add --legacy-peer-deps until 0.2.6
            </span>
          </span>
          <Btn href="https://github.com/vivek-k3/sbox-sdk">GitHub</Btn>
        </div>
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
          Cloud VMs, local Docker and an in-memory fake for tests. Anything a
          provider can&apos;t do is a compile error, not a surprise.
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
