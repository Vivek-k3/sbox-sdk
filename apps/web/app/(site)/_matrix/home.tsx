"use client";

import { useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DOT_FIELD, Readout } from "./readout";
import type { Line } from "./readout";
import { Sign } from "./sign";
import { Band, Body, Btn, Command, DOTO, Label, Title, useReduced } from "./ui";

/*
 * The homepage leads with sbox cloud's per-customer spend tracking and caps.
 * The open-source SDK keeps its own section further down (see ./sdk).
 */

const PLATFORM = "https://platform.sbox-sdk.dev";

/** Access is invite-only: the sign-in page is the waitlist. */
export const REQUEST_ACCESS = `${PLATFORM}/sign-in`;

/* ── hero: a per-customer spend board ─────────────────────────────────── */

const BUDGET = 25;

const CUSTOMERS = ["org_acme", "org_lumen", "usr_8f2k", "org_nova"] as const;

interface Beat {
  note: string;
  spend: number[];
}

// Sample data, one beat every 2.6 s. org_lumen climbs to its budget.
const BEATS: Beat[] = [
  { note: "every customer under budget", spend: [11.2, 14.6, 3.1, 7.4] },
  { note: "org_lumen at 80%: signed webhook", spend: [11.9, 20.1, 3.3, 7.9] },
  {
    note: "org_lumen at 100%: its new creates fail",
    spend: [12.4, 25, 3.4, 8.3],
  },
  {
    note: "its running sandboxes keep accruing",
    spend: [12.8, 25.6, 3.6, 8.6],
  },
];

const toneFor = (pct: number) =>
  pct >= 100 ? "#f87171" : pct >= 80 ? "#f5a524" : "#3d66f5";

const Meter = ({ pct, tone }: { pct: number; tone: string }) => (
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

const SpendBoard = () => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.3 });
  const reduce = useReduced();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (!inView || reduce) {
      return;
    }
    const id = setInterval(() => setK((v) => (v + 1) % BEATS.length), 2600);
    return () => clearInterval(id);
  }, [inView, reduce]);
  const beat = BEATS[reduce ? 2 : k];

  return (
    <div
      className="flex h-full flex-col justify-center"
      ref={ref}
      style={DOT_FIELD}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-y border-[#1c1c20] bg-[#0a0a0b]/80 px-5 py-3.5 sm:px-6 lg:px-8">
        <Label>estimated spend, this month</Label>
        <Label>budget ${BUDGET} each</Label>
      </div>
      {CUSTOMERS.map((id, i) => {
        const usd = beat.spend[i];
        const pct = Math.min(100, (usd / BUDGET) * 100);
        const tone = toneFor(pct);
        return (
          <div
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-[#1c1c20] bg-[#0a0a0b]/60 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:gap-5 sm:px-6 lg:px-8"
            key={id}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                className="size-2.5 shrink-0 rounded-full transition-colors duration-500"
                style={{
                  backgroundColor: tone,
                  boxShadow: pct >= 80 ? `0 0 10px ${tone}` : "none",
                }}
              />
              <span
                className={`${DOTO} truncate text-[18px] font-[800] text-[#ededef] sm:text-[21px]`}
              >
                {id}
              </span>
            </span>
            <span className="hidden sm:block">
              <Meter pct={pct} tone={tone} />
            </span>
            <span
              className="w-[64px] text-right font-mono text-[12.5px] tabular-nums transition-colors duration-500"
              style={{ color: pct >= 80 ? tone : "#a0a0ab" }}
            >
              ${usd.toFixed(2)}
            </span>
          </div>
        );
      })}
      <div className="flex min-h-[46px] items-center bg-[#0a0a0b]/80 px-5 sm:px-6 lg:px-8">
        <Label className="text-[#8da8ff]">{beat.note}</Label>
      </div>
      <p className="border-t border-[#1c1c20] bg-[#0a0a0b] px-5 py-3 font-mono text-[11px] text-[#8a8a94] sm:px-6 lg:px-8">
        Sample data
      </p>
    </div>
  );
};

export const SpendHero = () => (
  <Band className="border-t-0">
    <div className="grid lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <div className="flex flex-col justify-center border-[#1c1c20] px-6 pt-16 pb-12 lg:border-r lg:px-12 lg:py-24">
        <Title as="h1" lines={["Sandbox spend,", "per customer."]} />
        <Body className="mt-7 text-[17px]">
          Your agents start sandboxes for your customers. Tag each create with a
          customer ID. See estimated spend per customer, and refuse new
          sandboxes when one hits its budget.
        </Body>
        <div className="mt-9 flex flex-wrap gap-3">
          <Btn href={REQUEST_ACCESS} primary>
            Request access
          </Btn>
          <Btn href="#how">How it works</Btn>
        </div>
        <p className="mt-5 text-[13.5px] text-[#8a8a94]">
          Invite-only for now. Per-customer caps and signed webhooks are on Pro,
          $29 a month. Sandboxes run in your own provider accounts.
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

/* ── how it works ─────────────────────────────────────────────────────── */

const STEPS: { title: string; body: string; lines: Line[] }[] = [
  {
    body: "Pass your customer's ID to the cloud client. Every sandbox it creates carries that tag.",
    lines: [
      ["customerId: org_acme", "cmd"],
      ["sbox-customer header", "dim"],
    ],
    title: "Tag each create",
  },
  {
    body: "The dashboard lists each customer with running sandboxes and estimated spend this month.",
    lines: [
      ["org_acme   $12.40", "ok"],
      ["org_nova    $8.30", "ok"],
      ["estimated", "dim"],
    ],
    title: "See spend per customer",
  },
  {
    body: "Set a monthly budget per customer (Pro). Email alerts at 80% and 100%; signed webhooks on Pro. Past it, new creates fail.",
    lines: [
      ["80%  webhook sent", "warn"],
      ["100% QuotaExceeded", "fault"],
    ],
    title: "Cap and alert",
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
          <Readout className="h-[190px]" lines={s.lines} size="text-[19px]" />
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

/* ── the code ─────────────────────────────────────────────────────────── */

const CODE: [string, boolean][] = [
  ['import { createSandboxClient, SandboxError } from "sbox-sdk";', false],
  ['import { cloud } from "sbox-sdk/cloud";', false],
  ["", false],
  ["const client = createSandboxClient({", false],
  ["  provider: await cloud({ customerId: org.id }),", true],
  ["});", false],
  ["", false],
  ["try {", false],
  ["  const sandbox = await client.create();", false],
  ["} catch (err) {", false],
  [
    '  if (err instanceof SandboxError && err.code === "QuotaExceeded") {',
    true,
  ],
  ["    // this customer is over budget: tell them, don't retry", false],
  ["  }", false],
  ["}", false],
];

export const Tag = () => (
  <Band id="code">
    <div className="grid lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="border-[#1c1c20] px-6 py-14 lg:border-r lg:px-12 lg:py-20">
        <Title lines={["One field", "per customer."]} />
        <Body className="mt-6">
          Create one cloud client per customer. A create past that
          customer&apos;s budget throws QuotaExceeded. Other customers keep
          working.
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
  </Band>
);

/* ── what a budget does, exactly ──────────────────────────────────────── */

const FACTS = [
  ["checked", "When a sandbox is created"],
  ["spend", "Estimated from run time and hourly rates"],
  ["freshness", "Can lag up to about 60 seconds"],
  ["running sandboxes", "Keep running and keep accruing"],
  ["budgets", "Customer, API key, project or workspace"],
  ["alerts", "Email; signed webhook on Pro"],
  ["free", "Spend per customer; key, project and workspace caps"],
  ["pro, $29 a month", "Per-customer caps and signed webhooks"],
] as const;

export const Limits = () => (
  <Band id="limits">
    <div className="grid gap-6 px-6 py-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-end lg:px-12 lg:py-16">
      <Title lines={["A budget stops", "new work."]} />
      <Body className="lg:justify-self-end">
        A budget is a check on estimated spend when a sandbox is created. It
        does not stop sandboxes that are already running. Use it to stop
        starting new work, not as an invoice.
      </Body>
    </div>
    <dl className="grid border-t border-[#1c1c20] lg:grid-cols-2">
      {FACTS.map(([k, v], i) => (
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

/* ── closing call to action ───────────────────────────────────────────── */

export const HomeCta = () => (
  <Band>
    <Sign msg="request access" />
    <div className="flex flex-wrap items-center justify-center gap-3 border-t border-[#1c1c20] px-6 py-10">
      <Btn href={REQUEST_ACCESS} primary>
        Request access
      </Btn>
      <span className="flex flex-col items-start gap-1.5">
        <Command cmd="pnpm add sbox-sdk" />
        <span className="font-mono text-[11px] text-[#8a8a94]">
          npm: add --legacy-peer-deps until 0.2.6
        </span>
      </span>
      <Btn href="/general/overview">Read the docs</Btn>
    </div>
  </Band>
);
