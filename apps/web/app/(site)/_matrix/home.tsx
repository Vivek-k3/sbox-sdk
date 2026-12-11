"use client";

import { useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DOT_FIELD } from "./readout";
import { DOTO, Label, useReduced } from "./ui";

/*
 * sbox cloud on the homepage: the access link and a sample per-customer spend
 * board, the visual for the cloud section (see ./sdk).
 */

const PLATFORM = "https://platform.sbox-sdk.dev";

/** Access is invite-only: the sign-in page is the waitlist. */
export const REQUEST_ACCESS = `${PLATFORM}/sign-in`;

/* ── a per-customer spend board ───────────────────────────────────────── */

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

export const SpendBoard = () => {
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
