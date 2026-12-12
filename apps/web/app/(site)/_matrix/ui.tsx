"use client";

import { Check, Copy } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

/*
 * The frame around the displays: one ruled column, square corners, plus marks
 * where rules cross, and a strip of unlit dots between sections. Headlines
 * set in Doto with round dots; everything else Inter and Geist Mono.
 */

export const EASE = [0.16, 1, 0.3, 1] as const;

export const DOTO =
  "font-[family-name:var(--font-doto)] [font-variation-settings:'ROND'_100]";

export const Page = ({ children }: { children: ReactNode }) => (
  <div className="min-h-screen bg-[#0a0a0b] font-[family-name:var(--font-inter)] text-[#ededef] antialiased selection:bg-[#3d66f5]/40">
    <div className="overflow-x-clip">
      <div className="mx-auto max-w-[1240px] border-x border-[#1c1c20]">
        {children}
      </div>
    </div>
  </div>
);

const Cross = ({ className }: { className: string }) => (
  <svg
    aria-hidden
    className={`pointer-events-none absolute z-10 size-[11px] text-[#3a3a42] ${className}`}
    viewBox="0 0 11 11"
  >
    <path d="M5.5 0v11M0 5.5h11" stroke="currentColor" />
  </svg>
);

/** A ruled band. Crosses sit where its top rule meets the column edges. */
export const Band = ({
  children,
  className = "",
  id,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
}) => (
  <section
    className={`relative border-t border-[#1c1c20] ${className}`}
    id={id}
  >
    <Cross className="-top-[6px] -left-[6px]" />
    <Cross className="-top-[6px] -right-[6px]" />
    {children}
  </section>
);

/** A strip of unlit dots: the site's divider. */
export const DotStrip = ({ className = "h-6" }: { className?: string }) => (
  <div
    aria-hidden
    className={`border-t border-[#1c1c20] ${className}`}
    style={{
      backgroundImage: "radial-gradient(#1d1d23 1.4px, transparent 1.6px)",
      backgroundPosition: "4px 4px",
      backgroundSize: "8px 8px",
    }}
  />
);

/** Mono label, lowercase, small. */
export const Label = ({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) => (
  <span className={`font-mono text-[12px] text-[#8a8a94] ${className}`}>
    {children}
  </span>
);

/** Doto headline that powers on, line by line. */
/**
 * Reduced motion, but false on the server and the first client render so the
 * markup always hydrates; it flips once the page has mounted.
 */
export const useReduced = () => {
  const pref = useReducedMotion();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted && pref === true;
};

export const Title = ({
  lines,
  className = "",
  as: Tag = "h2",
}: {
  lines: string[];
  className?: string;
  as?: "h1" | "h2";
}) => {
  const reduce = useReduced();
  return (
    <Tag
      className={`${DOTO} font-[800] text-[#ededef] ${Tag === "h1" ? "text-[clamp(40px,4.6vw,66px)] leading-[0.98]" : "text-[clamp(30px,3.3vw,48px)] leading-[1.02]"} tracking-[-0.02em] ${className}`}
    >
      {lines.map((line, i) =>
        Tag === "h1" ? (
          <span
            className="sbox-flicker block"
            key={line}
            style={{ animationDelay: `${0.15 + i * 0.12}s` }}
          >
            {line}
          </span>
        ) : (
          <motion.span
            className="block"
            // `initial` must match the server render, so reduced motion only skips the flicker.
            initial={{ filter: "brightness(3)", opacity: 0 }}
            key={line}
            transition={
              reduce
                ? { duration: 0 }
                : { delay: i * 0.12, duration: 0.5, ease: "linear" }
            }
            viewport={{ amount: 0.2, once: true }}
            whileInView={{
              filter: "brightness(1)",
              opacity: reduce ? 1 : [0, 1, 0.4, 1],
            }}
          >
            {line}
          </motion.span>
        )
      )}
    </Tag>
  );
};

export const Body = ({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) => (
  <p
    className={`max-w-[46ch] text-[16px] leading-[1.6] text-[#a0a0ab] ${className}`}
  >
    {children}
  </p>
);

export const Btn = ({
  children,
  href,
  primary,
}: {
  children: ReactNode;
  href: string;
  primary?: boolean;
}) => (
  <a
    className={`inline-flex h-11 items-center gap-2 border px-5 text-[14px] font-medium transition-colors ${
      primary
        ? "border-[#3d66f5] bg-[#3d66f5] text-white hover:bg-[#3358e0]"
        : "border-[#2e2e33] text-[#ededef] hover:border-[#55555e]"
    }`}
    href={href}
  >
    {children}
  </a>
);

/** A copyable command in a square well. */
export const Command = ({
  cmd,
  className = "",
}: {
  cmd: string;
  className?: string;
}) => {
  const [done, setDone] = useState(false);
  return (
    <button
      className={`group inline-flex h-11 items-center gap-4 border border-[#232327] bg-[#0e0e11] pr-3 pl-4 font-mono text-[13.5px] text-[#ededef] transition-colors hover:border-[#3a3a42] ${className}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(cmd);
        } catch {
          // Clipboard blocked: still flash the tick, the command is on screen.
        }
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
      type="button"
    >
      <span>
        <span className="text-[#3d66f5]">$ </span>
        {cmd}
      </span>
      <span className="text-[#8a8a94] group-hover:text-[#ededef]">
        {done ? (
          <Check className="size-4 text-[#8da8ff]" />
        ) : (
          <Copy className="size-4" />
        )}
      </span>
    </button>
  );
};

/* ── nav and footer ─────────────────────────────────────────────────────── */

export const MarkDots = ({ className = "size-6" }: { className?: string }) => (
  <svg aria-hidden className={className} viewBox="0 0 32 32">
    <path
      d="M9.5 16h3.5c3 0 4-8.5 8-8.5M13 16h8.5M13 16c3 0 4 8.5 8 8.5"
      fill="none"
      stroke="#ededef"
      strokeDasharray="0.01 3.1"
      strokeLinecap="round"
      strokeWidth="2.6"
    />
    <circle cx="6.5" cy="16" fill="#3d66f5" r="3.6" />
    {[7.5, 16, 24.5].map((y) => (
      <circle cx="24.5" cy={y} fill="#ededef" key={y} r="2.4" />
    ))}
  </svg>
);

export const Nav = ({
  brand,
  home,
  links,
  cta,
  signIn,
}: {
  brand: string;
  home: string;
  links: readonly (readonly [string, string])[];
  cta: readonly [string, string];
  /** A quiet text link beside the button, for people who already have access. */
  signIn?: readonly [string, string];
}) => (
  <header className="sticky top-0 z-50 border-b border-[#1c1c20] bg-[#0a0a0b]/85 backdrop-blur-md">
    <nav className="flex h-16 items-center justify-between px-6">
      <a className="flex shrink-0 items-center gap-2.5" href={home}>
        <MarkDots />
        <span className="text-[15px] font-semibold tracking-[-0.02em]">
          {brand}
        </span>
      </a>
      <div className="hidden items-center gap-5 md:flex lg:gap-8">
        {links.map(([l, h]) => (
          <a
            className="text-[14px] whitespace-nowrap text-[#a0a0ab] transition-colors hover:text-[#ededef]"
            href={h}
            key={l}
          >
            {l}
          </a>
        ))}
      </div>
      <div className="flex items-center gap-5">
        {signIn ? (
          <a
            className="hidden text-[13.5px] whitespace-nowrap text-[#a0a0ab] transition-colors hover:text-[#ededef] lg:block"
            href={signIn[1]}
          >
            {signIn[0]}
          </a>
        ) : null}
        <a
          className="inline-flex h-9 items-center border border-[#2e2e33] px-4 whitespace-nowrap text-[13.5px] font-medium transition-colors hover:border-[#55555e]"
          href={cta[1]}
        >
          {cta[0]}
        </a>
      </div>
    </nav>
  </header>
);

export const Foot = ({
  blurb,
  cols,
  legal,
  wordmark,
}: {
  blurb: string;
  cols: [string, [string, string][]][];
  /** Footer links to legal pages that are out of draft; empty hides the row. */
  legal: readonly (readonly [string, string])[];
  wordmark: string;
}) => (
  <footer className="border-t border-[#1c1c20]">
    <div className="grid gap-12 px-6 py-16 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)]">
      <div>
        <MarkDots className="size-7" />
        <p className="mt-5 max-w-[32ch] text-[14px] leading-[1.6] text-[#868691]">
          {blurb}
        </p>
      </div>
      <div className="grid grid-cols-3 gap-6 sm:gap-10">
        {cols.map(([title, links]) => (
          <div key={title}>
            <Label>{title}</Label>
            <ul className="mt-4 space-y-2.5">
              {links.map(([l, h]) => (
                <li key={l}>
                  <a
                    className="text-[14px] text-[#a0a0ab] transition-colors hover:text-[#ededef]"
                    href={h}
                  >
                    {l}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
    <div className="flex flex-wrap justify-between gap-3 border-t border-[#1c1c20] px-6 py-5 font-mono text-[12px] text-[#8a8a94]">
      <span>2026 sbox. MIT licensed.</span>
      {legal.length > 0 && (
        <nav aria-label="Legal" className="flex gap-2">
          {legal.map(([l, h], i) => (
            <span className="flex gap-2" key={h}>
              {i > 0 && <span aria-hidden>·</span>}
              <a className="transition-colors hover:text-[#ededef]" href={h}>
                {l}
              </a>
            </span>
          ))}
        </nav>
      )}
      <span>Provider names and logos belong to their owners.</span>
    </div>
    <p
      aria-hidden
      className={`${DOTO} overflow-hidden border-t border-[#1c1c20] px-4 text-center text-[22vw] leading-[0.95] font-[900] text-[#141418] select-none lg:text-[260px]`}
    >
      {wordmark}
    </p>
  </footer>
);
