"use client";

import { useInView } from "motion/react";
import { useEffect, useRef, useState } from "react";

import { DOTO, useReduced } from "./ui";

/*
 * Text displays: lines set in Doto over a field of unlit dots, typed out like
 * a terminal on an LED panel. Crisp at any size, unlike text drawn in dots.
 */

export type Line = [
  text: string,
  kind: "cmd" | "ok" | "dim" | "warn" | "fault",
];

const TONE = {
  cmd: "text-[#ededef]",
  dim: "text-[#4d5a8f]",
  fault: "text-[#f87171]",
  ok: "text-[#8da8ff]",
  warn: "text-[#f5a524]",
} as const;

export const DOT_FIELD = {
  backgroundImage: "radial-gradient(#17171c 1.5px, transparent 1.8px)",
  backgroundPosition: "3px 3px",
  backgroundSize: "7px 7px",
};

export const Readout = ({
  lines,
  className = "",
  size = "text-[22px]",
  loop = true,
}: {
  lines: Line[];
  className?: string;
  size?: string;
  loop?: boolean;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.4 });
  const reduce = useReduced();
  const total = lines.reduce((n, [s]) => n + s.length + 8, 0);
  const [n, setN] = useState(0);

  useEffect(() => {
    if (reduce) {
      setN(total);
      return;
    }
    if (!inView) {
      return;
    }
    const id = setInterval(() => {
      setN((v) => (v >= total + 40 ? (loop ? 0 : v) : v + 1));
    }, 38);
    return () => clearInterval(id);
  }, [inView, reduce, total, loop]);

  let left = n;
  return (
    <div
      className={`relative flex flex-col justify-center px-7 ${className}`}
      ref={ref}
      style={DOT_FIELD}
    >
      {lines.map(([s, kind], i) => {
        const shown =
          kind === "cmd" ? s.slice(0, Math.max(0, left)) : left >= 1 ? s : "";
        const typing = left > 0 && left < s.length + 8;
        left -= s.length + 8;
        return (
          <p
            className={`${DOTO} ${size} leading-[1.5] font-[800] whitespace-pre ${TONE[kind]}`}
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed lines
            key={i}
          >
            {shown || " "}
            {typing && kind === "cmd" ? (
              <span className="animate-pulse text-[#3d66f5]">█</span>
            ) : null}
          </p>
        );
      })}
    </div>
  );
};
