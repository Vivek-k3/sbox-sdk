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

const PLATFORM = "https://platform.sbox-sdk.dev";

/** Access is invite-only in the beta: the sign-in page shows the waitlist. */
export const REQUEST_ACCESS = `${PLATFORM}/sign-in`;
export const SIGN_IN = `${PLATFORM}/sign-in?view=sign-in`;
export const SUPPORT_EMAIL = "support@sbox-sdk.dev";

/*
 * The hosted gateway runs 16 providers today. That is not the SDK's count
 * (LIVE_COUNT), so it can't be derived from it: bump it when the gateway adds
 * one.
 */
export const CLOUD_PROVIDERS = 16;

/** The small "Have an invite?" line that sits under every access button. */
const InviteLink = ({ className = "" }: { className?: string }) => (
  <p className={`text-[13px] text-[#6b6b75] ${className}`}>
    Have an invite?{" "}
    <a
      className="text-[#a0a0ab] underline decoration-[#3a3a42] underline-offset-4 transition-colors hover:text-[#ededef]"
      href={SIGN_IN}
    >
      Sign in
    </a>
  </p>
);

export const CloudHero = () => (
  <Band className="border-t-0">
    <div className="grid lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
      <div className="flex flex-col justify-center border-[#1c1c20] px-6 pt-16 pb-12 lg:border-r lg:px-12 lg:py-24">
        <Title as="h1" lines={["OpenRouter for", "sandboxes."]} />
        <Body className="mt-7 text-[17px]">
          One key for every sandbox provider, with routing, failover and usage
          in one place. Bring your own provider keys; each provider bills you
          directly.
        </Body>
        <div className="mt-9 flex flex-wrap gap-3">
          <Btn href={REQUEST_ACCESS} primary>
            Request access
          </Btn>
          <Btn href="#how">How it works</Btn>
        </div>
        <InviteLink className="mt-4" />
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
    body: "Add the providers you already pay for. Each key is tested before it's saved.",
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
                className={`hidden text-right font-mono text-[12px] sm:block ${down ? "text-[#f87171]" : out ? "text-[#f5a524]" : ph.shares[i] ? "text-[#8da8ff]" : "text-[#4a4a52]"}`}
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
        <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-3 font-mono text-[11px] text-[#4a4a52] lg:px-10">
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
  outage: "outage detected: every account reroutes",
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
          Provider health is shared by every sbox instance. When several
          accounts see a provider fail, or your key gets rate limited, new
          sandboxes go to your other providers first within seconds. It applies
          when a sandbox is created: one that is running stays where it is. Your
          dashboard shows each provider&apos;s own status page too, linked.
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
        <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-3 font-mono text-[11px] text-[#4a4a52] lg:px-10">
          Sample dashboard
        </p>
      </div>
    </Band>
  );
};

/* ── usage ─────────────────────────────────────────────────────────────── */

export const Usage = () => (
  <Band id="usage">
    <div className="grid lg:grid-cols-2">
      <div className="border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Title lines={["Every provider,", "one usage view."]} />
        <Body className="mt-6">
          Sandboxes, run time and estimated spend across all your providers, in
          one dashboard. Break it down by workspace, project, API key and
          end-customer.
        </Body>
      </div>
      <Readout
        className="min-h-[280px] border-t border-[#1c1c20] lg:border-t-0"
        lines={[
          ["e2b       412 runs", "ok"],
          ["modal     188 runs", "ok"],
          ["daytona    64 runs", "ok"],
          ["by project, key, customer", "dim"],
        ]}
        size="text-[clamp(18px,2vw,26px)]"
      />
    </div>
  </Band>
);

/* ── spend caps ────────────────────────────────────────────────────────── */

const CAP_SCOPES = ["Workspace", "Project", "API key", "End customer"] as const;

interface CapBeat {
  note: string;
  /** Share of each monthly cap used, in CAP_SCOPES order. */
  used: number[];
}

// Sample caps, one beat every 2.6 s.
const CAP_BEATS: CapBeat[] = [
  { note: "every cap has room", used: [32, 48, 20, 12] },
  {
    note: "one customer at 84%: email and signed webhook",
    used: [34, 52, 22, 84],
  },
  {
    note: "customer at 100%: its new sandboxes stop, everyone else keeps going",
    used: [36, 55, 24, 100],
  },
  { note: "new month: caps reset", used: [3, 2, 1, 0] },
];

const capTone = (pct: number) =>
  pct >= 100 ? "#f87171" : pct >= 80 ? "#f5a524" : "#3d66f5";

const capText = (pct: number) =>
  pct >= 100 ? "QuotaExceeded" : pct >= 80 ? "alert sent" : `${pct}% used`;

export const Spend = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.3 });
  const reduce = useReduced();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (!inView || reduce) {
      return;
    }
    const id = setInterval(() => setK((v) => (v + 1) % CAP_BEATS.length), 2600);
    return () => clearInterval(id);
  }, [inView, reduce]);
  const beat = CAP_BEATS[reduce ? 1 : k];

  return (
    <Band id="spend">
      <div className="grid gap-6 px-6 py-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:px-12 lg:py-16">
        <Title lines={["Cap what", "agents spend."]} />
        <Body className="lg:justify-self-end">
          Set a monthly cap on a workspace, project or API key, and get an email
          at 80% and 100%. Pro adds per-end-customer caps and signed webhooks.
          At the limit new sandboxes stop; running ones keep going.
        </Body>
      </div>
      <div className="border-t border-[#1c1c20]" ref={ref} style={DOT_FIELD}>
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1c1c20] bg-[#0a0a0b]/80 px-6 py-4 lg:px-10">
          <Label>monthly caps</Label>
          <Label>{beat.note}</Label>
        </div>
        {CAP_SCOPES.map((scope, i) => {
          const pct = beat.used[i];
          const tone = capTone(pct);
          return (
            <div
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-[#1c1c20] bg-[#0a0a0b]/60 px-5 py-4 last:border-b-0 sm:gap-4 sm:px-6 lg:grid-cols-[minmax(0,1.2fr)_auto_minmax(0,1fr)] lg:px-10"
              key={scope}
            >
              <span className="flex min-w-0 items-center gap-2.5 sm:gap-3">
                <span
                  className="size-2.5 shrink-0 rounded-full transition-colors duration-500"
                  style={{
                    backgroundColor: tone,
                    boxShadow: pct >= 80 ? `0 0 10px ${tone}` : "none",
                  }}
                />
                <span
                  className={`${DOTO} truncate text-[18px] font-[800] text-[#ededef] sm:text-[22px]`}
                >
                  {scope}
                </span>
              </span>
              <Dots pct={pct} tone={tone} />
              <span
                className="hidden text-right font-mono text-[12px] transition-colors duration-500 lg:block"
                style={{ color: pct >= 80 ? tone : "#868691" }}
              >
                {capText(pct)}
              </span>
            </div>
          );
        })}
        <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-3 font-mono text-[11px] text-[#4a4a52] lg:px-10">
          Sample caps. Spend is estimated from sandbox run time and lags by
          about a minute. The check runs when a sandbox is created, so a cap
          stops new sandboxes, not running ones, and can be overshot.
        </p>
      </div>
    </Band>
  );
};

/* ── keys and bill ─────────────────────────────────────────────────────── */

export const Guards = () => (
  <Band id="security">
    <div className="grid md:grid-cols-2">
      <div>
        <Readout
          className="h-[230px]"
          lines={[
            ["put    E2B_API_KEY", "cmd"],
            ["seal   AES-256-GCM", "dim"],
            ["bind   workspace", "dim"],
            ["stored ••••••••", "ok"],
          ]}
          size="text-[20px]"
        />
        <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
          <h3 className="text-[17px] font-medium tracking-[-0.01em]">
            Keys go in, never out
          </h3>
          <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
            Each provider key is encrypted with its own AES-256-GCM data key,
            bound to its workspace and provider. Keys are write-only: never
            shown again, never returned by the API, and decrypted only inside
            the API.
          </p>
        </div>
      </div>
      <div className="border-t border-[#1c1c20] md:border-t-0 md:border-l">
        <Readout
          className="h-[230px]"
          lines={[
            ["e2b     your account", "ok"],
            ["modal   your account", "ok"],
            ["sbox    one key", "dim"],
          ]}
          size="text-[20px]"
        />
        <div className="border-t border-[#1c1c20] px-6 py-7 lg:px-8">
          <h3 className="text-[17px] font-medium tracking-[-0.01em]">
            Your accounts, your bill
          </h3>
          <p className="mt-2 text-[14.5px] leading-[1.6] text-[#868691]">
            Bring your own provider keys; each provider bills you directly. The
            open-source SDK runs the same router without the cloud, so nothing
            locks you in.
          </p>
        </div>
      </div>
    </div>
  </Band>
);

/* ── pricing ───────────────────────────────────────────────────────────── */

interface Plan {
  name: string;
  price: string;
  unit?: string;
  blurb: string;
  items: string[];
}

const PLANS: Plan[] = [
  {
    blurb: "Everything you need to run one product on it.",
    items: [
      "2 projects",
      "3 seats",
      "5,000 routed sandbox sessions a month",
      "7 days of analytics",
      "Spend caps per workspace, project and API key, with email alerts",
      "Failover and routing across all your providers",
    ],
    name: "Free",
    price: "$0",
  },
  {
    blurb: "More projects, more room and per-customer control.",
    items: [
      "20 projects",
      "Unlimited seats",
      "50,000 routed sessions a month",
      "30 days of analytics",
      "Spend caps per end customer",
      "Signed webhook alerts",
      "Everything else in Free",
    ],
    name: "Pro",
    price: "$29",
    unit: "/month per workspace",
  },
  {
    blurb: "Email us for higher volume or custom terms.",
    items: [],
    name: "Need more?",
    price: "Custom",
  },
];

const PRICING_NOTES = [
  "You pay your sandbox providers directly.",
  "A routed session is one sandbox created through sbox cloud.",
  "Paid plans open with general availability. Until then, nothing is billed.",
] as const;

export const Pricing = () => (
  <Band id="pricing">
    <div className="flex flex-wrap items-center justify-between gap-5 px-6 py-10 lg:px-12 lg:py-12">
      <Title lines={["Free to start."]} />
      <span className="inline-flex items-center gap-2.5 border border-[#2e2e33] px-3 py-1.5 font-mono text-[12px] text-[#8da8ff]">
        <span className="size-1.5 rounded-full bg-[#3d66f5] shadow-[0_0_8px_#3d66f5]" />
        invite-only beta
      </span>
    </div>
    <div className="grid border-t border-[#1c1c20] md:grid-cols-3">
      {PLANS.map((plan, i) => (
        <div
          className={`flex flex-col px-6 py-8 lg:px-8 ${i ? "border-t border-[#1c1c20] md:border-t-0 md:border-l" : ""}`}
          key={plan.name}
        >
          <Label>{plan.name}</Label>
          <p className="mt-4 flex flex-wrap items-baseline gap-x-2">
            <span
              className={`${DOTO} text-[56px] leading-none font-[800] text-[#ededef]`}
            >
              {plan.price}
            </span>
            {plan.unit ? (
              <span className="text-[14px] text-[#868691]">{plan.unit}</span>
            ) : null}
          </p>
          <p className="mt-4 text-[14.5px] leading-[1.6] text-[#a0a0ab]">
            {plan.blurb}
          </p>
          {plan.items.length ? (
            <ul className="mt-6 space-y-3 border-t border-[#1c1c20] pt-6">
              {plan.items.map((item) => (
                <li
                  className="flex gap-3 text-[14.5px] leading-[1.5] text-[#d4d4da]"
                  key={item}
                >
                  <span className="mt-[8px] size-1.5 shrink-0 rounded-full bg-[#3d66f5]" />
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mt-auto pt-8">
            {plan.name === "Free" ? (
              <>
                <Btn href={REQUEST_ACCESS} primary>
                  Request access
                </Btn>
                <InviteLink className="mt-3" />
              </>
            ) : plan.name === "Pro" ? (
              <p className="font-mono text-[12px] text-[#6b6b75]">
                Opens with general availability
              </p>
            ) : (
              <Btn href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</Btn>
            )}
          </div>
        </div>
      ))}
    </div>
    <ul className="grid gap-x-12 gap-y-2 border-t border-[#1c1c20] bg-[#0a0a0b] px-6 py-5 font-mono text-[12px] leading-[1.6] text-[#6b6b75] lg:grid-cols-2 lg:px-12">
      {PRICING_NOTES.map((note) => (
        <li key={note}>{note}</li>
      ))}
    </ul>
  </Band>
);

/* ── spec sheet ────────────────────────────────────────────────────────── */

const SPEC = [
  ["providers", `${CLOUD_PROVIDERS} today`],
  ["provider keys", "Own AES-256-GCM data key each, write-only"],
  ["routing", "Priority, cheapest, fastest, round robin"],
  ["failover", "Safe, always or never"],
  ["outage protection", "Health shared by every instance"],
  ["provider status", "Shown and linked in the dashboard"],
  ["usage", "Workspace, project, API key or end customer"],
  ["spend caps", "Workspace, project, API key or end customer"],
  ["billing", "Straight from your providers"],
  ["alerts", "Email on Free; signed webhook on Pro, at 80% and 100%"],
  ["sign-in", "GitHub, then passkey. Invite-only in the beta"],
  ["plans", "Free, or Pro at $29 a month per workspace"],
  ["client", "MIT licensed. Runs without the cloud"],
] as const;

export const Spec = () => (
  <Band id="spec">
    <div className="px-6 py-10 lg:px-12 lg:py-12">
      <Title lines={["The spec sheet."]} />
    </div>
    <dl className="grid border-t border-[#1c1c20] lg:grid-cols-2">
      {SPEC.map(([k, v], i) => (
        <div
          className={`flex items-baseline justify-between gap-6 border-b border-[#1c1c20] px-6 py-5 lg:px-12 ${i % 2 ? "lg:border-l" : ""}`}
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
    <Sign msg="request access" />
    <div className="flex flex-col items-center gap-4 border-t border-[#1c1c20] px-6 py-10">
      <div className="flex flex-wrap items-center justify-center gap-3">
        <Command cmd="npm i sbox-sdk" />
        <Btn href={REQUEST_ACCESS} primary>
          Request access
        </Btn>
        <Btn href="/">Explore the SDK</Btn>
      </div>
      <InviteLink />
    </div>
  </Band>
);
