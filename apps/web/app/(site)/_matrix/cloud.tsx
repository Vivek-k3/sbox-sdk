"use client";

import { AnimatePresence, motion, useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DotMatrix } from "./dots";
import { keyring } from "./paints";
import { DOT_FIELD, Readout } from "./readout";
import type { Line } from "./readout";
import { PROVIDER_ICONS } from "./shared";
import { Sign } from "./sign";
import { Band, Body, Btn, Command, DOTO, Label, Title, useReduced } from "./ui";

/* sbox cloud on the same panel: keys in, one key out, routes on a board. */

export const DASHBOARD = "https://platform.sbox-sdk.dev";

export const CloudHero = () => (
  <Band className="border-t-0">
    <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="flex flex-col justify-center border-[#1c1c20] px-6 pt-16 pb-12 lg:border-r lg:px-12 lg:py-24">
        <Title as="h1" lines={["One key.", "Every sandbox."]} />
        <Body className="mt-7 text-[17px]">
          Bring your provider keys once. Your code gets one key that routes,
          fails over and meters every sandbox.
        </Body>
        <div className="mt-9 flex flex-wrap gap-3">
          <Btn href={DASHBOARD} primary>
            Get your key
          </Btn>
          <Btn href="#how">How it works</Btn>
        </div>
        <p className="mt-4 text-[13px] text-[#868691]">
          Invite-only for now — join the waitlist.
        </p>
      </div>
      <div className="relative h-[320px] border-t border-[#1c1c20] sm:h-[420px] lg:h-auto lg:min-h-[540px] lg:border-t-0">
        <DotMatrix
          className="absolute inset-0"
          label="Provider keys go into a vault, one key comes out and fans out to providers"
          paint={keyring}
          still={5440}
          pitch={7}
        />
        <Label className="absolute bottom-4 left-5">your provider keys</Label>
        <Label className="absolute right-5 bottom-4">SBOX_API_KEY</Label>
      </div>
    </div>
  </Band>
);

const STEPS: { title: string; body: string; lines: Line[] }[] = [
  {
    body: "Add the providers you already pay for. Each key is checked right after it's saved, and the dashboard shows the result.",
    lines: [
      ["+ e2b      passing", "ok"],
      ["+ modal    passing", "ok"],
      ["+ vercel   testing", "dim"],
    ],
    title: "Connect providers",
  },
  {
    body: "One key per project. It's shown once and stored only as a hash.",
    lines: [
      ["sbox_live_8kQ2", "cmd"],
      ["shown once", "dim"],
    ],
    title: "Create a key",
  },
  {
    body: "Point the cloud client at it. The rest of your code stays the same.",
    lines: [
      ["- sbox-sdk/e2b", "fault"],
      ["+ sbox-sdk/cloud", "ok"],
    ],
    title: "Swap one import",
  },
];

export const How = () => (
  <Band id="how">
    <div className="px-6 py-10 lg:px-12 lg:py-12">
      <Title lines={["Three steps."]} />
    </div>
    <div className="grid border-t border-[#1c1c20] md:grid-cols-3">
      {STEPS.map((s, i) => (
        <div
          className={
            i ? "border-t border-[#1c1c20] md:border-t-0 md:border-l" : ""
          }
          key={s.title}
        >
          <Readout className="h-[190px]" lines={s.lines} size="text-[20px]" />
          <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
            <h3 className="text-[17px] font-medium tracking-[-0.01em]">
              {s.title}
            </h3>
            <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
              {s.body}
            </p>
          </div>
        </div>
      ))}
    </div>
  </Band>
);

/* ── the route board ───────────────────────────────────────────────────── */

const ROUTES = [
  ["e2b", "E2B"],
  ["daytona", "Daytona"],
  ["vercel", "Vercel"],
  ["modal", "Modal"],
  ["northflank", "Northflank"],
] as const;

interface Phase {
  strategy: string;
  shares: number[];
  down?: number;
  out?: number;
  note: string;
}

// Sample routing, one beat every 2.6 s.
const PHASES: Phase[] = [
  {
    note: "all calls to the first route",
    shares: [100, 0, 0, 0, 0],
    strategy: "Priority",
  },
  {
    note: "lowest rate you set",
    shares: [0, 0, 0, 0, 100],
    strategy: "Cheapest",
  },
  {
    note: "fastest recent create",
    shares: [0, 100, 0, 0, 0],
    strategy: "Fastest",
  },
  {
    note: "spread evenly",
    shares: [20, 20, 20, 20, 20],
    strategy: "Round robin",
  },
  {
    down: 0,
    note: "e2b failing, next route picks up",
    shares: [40, 60, 0, 0, 0],
    strategy: "Priority",
  },
  {
    note: "three failures: sits out 60 s",
    out: 0,
    shares: [0, 100, 0, 0, 0],
    strategy: "Priority",
  },
];

const Dots = ({ pct, tone }: { pct: number; tone: string }) => (
  <div className="flex gap-[2px] sm:gap-[3px]">
    {Array.from({ length: 20 }, (_, i) => (
      <span
        className="size-[5px] rounded-full transition-colors duration-500 sm:size-[6px]"
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed meter
        key={i}
        style={{ backgroundColor: i < Math.round(pct / 5) ? tone : "#1d1d23" }}
      />
    ))}
  </div>
);

export const Routing = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.3 });
  const reduce = useReduced();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (!inView || reduce) {
      return;
    }
    const id = setInterval(() => setK((v) => (v + 1) % PHASES.length), 2600);
    return () => clearInterval(id);
  }, [inView, reduce]);
  const ph = PHASES[k];

  return (
    <Band id="routing">
      <div className="grid gap-6 px-6 py-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:px-12 lg:py-16">
        <Title lines={["Every call", "finds a route."]} />
        <Body className="lg:justify-self-end">
          Pick a strategy per project. When a provider fails, the next one picks
          up; three failures in a row and it sits out for 60 seconds.
        </Body>
      </div>
      <div className="border-t border-[#1c1c20]" ref={ref} style={DOT_FIELD}>
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1c1c20] bg-[#0a0a0b]/80 px-6 py-4 lg:px-10">
          <div className="flex items-center gap-4">
            <Label>strategy</Label>
            <AnimatePresence mode="wait">
              <motion.span
                animate={{ opacity: [0, 1, 0.4, 1] }}
                className={`${DOTO} text-[24px] font-[800] text-[#8da8ff]`}
                exit={{ opacity: 0 }}
                initial={{ opacity: 0 }}
                key={ph.strategy + k}
                transition={{ duration: 0.4 }}
              >
                {ph.strategy}
              </motion.span>
            </AnimatePresence>
          </div>
          <Label>{ph.note}</Label>
        </div>
        {ROUTES.map(([id, name], i) => {
          const Icon = PROVIDER_ICONS[id];
          const down = ph.down === i;
          const out = ph.out === i;
          const tone = down ? "#f87171" : out ? "#f5a524" : "#3d66f5";
          return (
            <div
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-[#1c1c20] bg-[#0a0a0b]/60 px-5 py-4 sm:gap-4 sm:px-6 last:border-b-0 sm:grid-cols-[minmax(0,1.2fr)_auto_minmax(0,1fr)] lg:px-10"
              key={id}
            >
              <span className="flex min-w-0 items-center gap-2.5 sm:gap-3">
                <span
                  className="size-2.5 shrink-0 rounded-full transition-colors duration-500"
                  style={{
                    backgroundColor:
                      ph.shares[i] > 0 || down ? tone : out ? tone : "#2a2a30",
                    boxShadow:
                      ph.shares[i] > 0 || down || out
                        ? `0 0 10px ${tone}`
                        : "none",
                  }}
                />
                <span className="shrink-0 text-[#868691]">
                  {Icon ? <Icon className="size-4" /> : null}
                </span>
                <span
                  className={`${DOTO} truncate text-[18px] font-[800] text-[#ededef] sm:text-[22px]`}
                >
                  {name}
                </span>
              </span>
              <Dots pct={down ? 100 : ph.shares[i]} tone={tone} />
              <span
                className={`hidden text-right font-mono text-[12px] sm:block ${down ? "text-[#f87171]" : out ? "text-[#f5a524]" : ph.shares[i] ? "text-[#8da8ff]" : "text-[#8a8a94]"}`}
              >
                {down
                  ? "failing"
                  : out
                    ? "sitting out"
                    : ph.shares[i]
                      ? `${ph.shares[i]}% of calls`
                      : "standby"}
              </span>
            </div>
          );
        })}
        <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-3 font-mono text-[11px] text-[#8a8a94] lg:px-10">
          Sample routing
        </p>
      </div>
    </Band>
  );
};

/* ── outage protection ─────────────────────────────────────────────────── */

type Health = "ok" | "limited" | "outage";

const HEALTH_ROUTES = [
  ["e2b", "E2B", "All Systems Operational"],
  ["modal", "Modal", "Operational"],
  ["northflank", "Northflank", "Operational"],
  ["daytona", "Daytona", "Operational"],
] as const;

interface HealthBeat {
  note: string;
  states: Health[];
}

// Sample dashboard, one beat every 2.6 s.
const HEALTH_BEATS: HealthBeat[] = [
  { note: "every provider healthy", states: ["ok", "ok", "ok", "ok"] },
  {
    note: "your modal key hit a rate limit",
    states: ["ok", "limited", "ok", "ok"],
  },
  {
    note: "northflank failing for several accounts",
    states: ["ok", "ok", "outage", "ok"],
  },
  { note: "recovered: back in rotation", states: ["ok", "ok", "ok", "ok"] },
];

const HEALTH_TONE: Record<Health, string> = {
  limited: "#f5a524",
  ok: "#4ade80",
  outage: "#f87171",
};

const HEALTH_TEXT: Record<Health, string> = {
  limited: "rate limited: other keys first, 30 s",
  ok: "",
  outage: "outage detected: new creates reroute",
};

// Phones get the short form so the provider name keeps its room.
const HEALTH_SHORT: Record<Health, string> = {
  limited: "rate limited",
  ok: "",
  outage: "outage detected",
};

export const Outage = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.3 });
  const reduce = useReduced();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (!inView || reduce) {
      return;
    }
    const id = setInterval(
      () => setK((v) => (v + 1) % HEALTH_BEATS.length),
      2600
    );
    return () => clearInterval(id);
  }, [inView, reduce]);
  const beat = HEALTH_BEATS[reduce ? 2 : k];

  return (
    <Band id="outages">
      <div className="grid gap-6 px-6 py-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:px-12 lg:py-16">
        <Title lines={["One outage,", "everyone reroutes."]} />
        <Body className="lg:justify-self-end">
          Provider health is shared by every sbox instance when Redis (Upstash)
          is configured. When several accounts see a provider fail, or your key
          gets rate limited, new sandboxes go to your other providers first
          within seconds. It applies when a sandbox is created: one that is
          running stays where it is. Your dashboard shows each provider&apos;s
          own status page too, linked.
        </Body>
      </div>
      <div className="border-t border-[#1c1c20]" ref={ref} style={DOT_FIELD}>
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1c1c20] bg-[#0a0a0b]/80 px-6 py-4 lg:px-10">
          <Label>provider health</Label>
          <Label>{beat.note}</Label>
        </div>
        {HEALTH_ROUTES.map(([id, name, status], i) => {
          const Icon = PROVIDER_ICONS[id];
          const state = beat.states[i];
          const tone = HEALTH_TONE[state];
          return (
            <div
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-[#1c1c20] bg-[#0a0a0b]/60 px-5 py-4 last:border-b-0 sm:gap-4 sm:px-6 lg:px-10"
              key={id}
            >
              <span className="flex min-w-0 items-center gap-2.5 sm:gap-3">
                <span
                  className="size-2.5 shrink-0 rounded-full transition-colors duration-500"
                  style={{
                    backgroundColor: tone,
                    boxShadow: state === "ok" ? "none" : `0 0 10px ${tone}`,
                  }}
                />
                <span className="shrink-0 text-[#868691]">
                  {Icon ? <Icon className="size-4" /> : null}
                </span>
                <span
                  className={`${DOTO} truncate text-[18px] font-[800] text-[#ededef] sm:text-[22px]`}
                >
                  {name}
                </span>
              </span>
              <span
                className="text-right font-mono text-[12px] transition-colors duration-500"
                style={{ color: state === "ok" ? "#868691" : tone }}
              >
                {state === "ok" ? (
                  `${status} ↗`
                ) : (
                  <>
                    <span className="sm:hidden">{HEALTH_SHORT[state]}</span>
                    <span className="hidden sm:inline">
                      {HEALTH_TEXT[state]}
                    </span>
                  </>
                )}
              </span>
            </div>
          );
        })}
        <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-3 font-mono text-[11px] text-[#8a8a94] lg:px-10">
          Sample dashboard
        </p>
      </div>
    </Band>
  );
};

/* ── vault and budgets ─────────────────────────────────────────────────── */

const Budget = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.4 });
  const reduce = useReduced();
  const [pct, setPct] = useState(40);
  useEffect(() => {
    if (reduce) {
      setPct(86);
      return;
    }
    if (!inView) {
      return;
    }
    const id = setInterval(() => setPct((v) => (v >= 130 ? 40 : v + 1)), 60);
    return () => clearInterval(id);
  }, [inView, reduce]);
  const p = Math.min(100, pct);
  const tone = p >= 100 ? "#f87171" : p >= 80 ? "#f5a524" : "#3d66f5";
  return (
    <div
      className="flex h-[230px] flex-col justify-center gap-5 px-7"
      ref={ref}
      style={DOT_FIELD}
    >
      <div className="flex items-baseline justify-between">
        <span
          className={`${DOTO} text-[56px] leading-none font-[800]`}
          style={{ color: tone }}
        >
          {p}%
        </span>
        <Label>project budget</Label>
      </div>
      <div className="flex justify-between gap-[2px]">
        {Array.from({ length: 40 }, (_, i) => (
          <span
            className="aspect-square max-w-[7px] min-w-0 flex-1 rounded-full"
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed meter
            key={i}
            style={{
              backgroundColor: i < Math.round(p / 2.5) ? tone : "#1d1d23",
            }}
          />
        ))}
      </div>
      <p className="h-5 font-mono text-[12px]" style={{ color: tone }}>
        {p >= 100
          ? "QuotaExceeded: new sandboxes blocked"
          : p >= 80
            ? "alert sent: email and webhook"
            : ""}
      </p>
    </div>
  );
};

export const Guards = () => (
  <Band id="security">
    <div className="grid md:grid-cols-2">
      <div>
        <Readout
          className="h-[230px]"
          lines={[
            ["put    E2B_API_KEY", "cmd"],
            ["seal   AES-256-GCM", "dim"],
            ["wrap   AWS KMS", "dim"],
            ["stored ••••7f2a", "ok"],
          ]}
          size="text-[20px]"
        />
        <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
          <h3 className="text-[17px] font-medium tracking-[-0.01em]">
            Keys go in, never out
          </h3>
          <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
            Each provider key is sealed with its own data key under AWS KMS.
            Only the last four characters are ever shown again.
          </p>
        </div>
      </div>
      <div className="border-t border-[#1c1c20] md:border-t-0 md:border-l">
        <Budget />
        <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
          <h3 className="text-[17px] font-medium tracking-[-0.01em]">
            Spend stays inside the lines
          </h3>
          <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
            Cap a workspace, project, key or customer. Alerts at 80%; at the
            limit new sandboxes stop and running ones keep going.
          </p>
        </div>
      </div>
    </div>
  </Band>
);

/* ── spec sheet ────────────────────────────────────────────────────────── */

const SPEC = [
  ["providers", "16, billed to your own accounts"],
  ["provider keys", "AES-256-GCM under AWS KMS, write-only"],
  ["routing", "Priority, cheapest, fastest, round robin"],
  ["failover", "Safe, always or never"],
  ["outage protection", "Shared when Redis (Upstash) is configured"],
  ["provider status", "Shown and linked in the dashboard"],
  ["budgets", "Workspace, project, key or customer"],
  ["alerts", "Email and signed webhook at 80% and 100%"],
  ["sign-in", "GitHub or passkey"],
  ["client", "MIT licensed, part of sbox-sdk"],
] as const;

export const Spec = () => (
  <Band id="spec">
    <div className="px-6 py-10 lg:px-12 lg:py-12">
      <Title lines={["The spec sheet."]} />
    </div>
    <dl className="grid border-t border-[#1c1c20] lg:grid-cols-2">
      {SPEC.map(([k, v], i) => (
        <div
          className={`flex items-baseline justify-between gap-6 border-b border-[#1c1c20] px-6 py-5 lg:px-12 ${i % 2 ? "sm:border-l" : ""}`}
          key={k}
        >
          <dt className="shrink-0">
            <Label className="whitespace-nowrap">{k}</Label>
          </dt>
          <dd className="text-right text-[15px] text-[#d4d4da]">{v}</dd>
        </div>
      ))}
    </dl>
  </Band>
);

export const CloudCta = () => (
  <Band>
    <Sign msg="get your key" />
    <div className="flex flex-wrap items-center justify-center gap-3 border-t border-[#1c1c20] px-6 py-10">
      <Command cmd="npm i sbox-sdk" />
      <Btn href={DASHBOARD} primary>
        Get your key
      </Btn>
      <Btn href="/">Explore the SDK</Btn>
    </div>
  </Band>
);
