import type { SVGProps } from "react";

import { CAPABILITY_KEYS, PROVIDERS } from "@/lib/capabilities";
import { PROVIDER_ICONS } from "@/lib/icons";

/*
 * The sbox routing mark, shared with sbox cloud: one source fanning out to
 * three ends. Branches and ends take currentColor, the source takes `accent`.
 */
const BRANCHES = "M9.5 16h3.5c3 0 4-8.5 8-8.5M13 16h8.5M13 16c3 0 4 8.5 8 8.5";
const ENDS = [7.5, 16, 24.5];

export const Mark = ({
  accent = "currentColor",
  ...props
}: SVGProps<SVGSVGElement> & { accent?: string }) => (
  <svg aria-hidden fill="none" viewBox="0 0 32 32" {...props}>
    <path
      d={BRANCHES}
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2.4"
    />
    <circle cx="6.5" cy="16" fill={accent} r="4" />
    {ENDS.map((y) => (
      <circle cx="24.5" cy={y} fill="currentColor" key={y} r="2.6" />
    ))}
  </svg>
);

export const LIVE = PROVIDERS.filter((p) => !p.deprecated);
export const LIVE_COUNT = LIVE.length;
export const CAP_COUNT = CAPABILITY_KEYS.length;
export { PROVIDER_ICONS };

/** The providers the code-swap demos cycle through, in order. */
export const SWAP = [
  { fn: "e2b", id: "e2b", name: "E2B" },
  { fn: "vercel", id: "vercel", name: "Vercel" },
  { fn: "daytona", id: "daytona", name: "Daytona" },
  { fn: "modal", id: "modal", name: "Modal" },
  { fn: "docker", id: "docker", name: "Docker" },
] as const;
