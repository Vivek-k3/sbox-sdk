import type { SVGProps } from "react";

// Authored glyph (not a brand mark) for Agent37: an always-on box with a
// crescent, for instances that sleep when idle. `currentColor`, matching the
// other provider icons.
export const Agent37Icon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="none"
    height="1em"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth="1.7"
    viewBox="0 0 24 24"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <rect height="16" rx="3" width="18" x="3" y="4" />
    <path d="M14.5 8.5a3.5 3.5 0 1 0 3 5.2 2.8 2.8 0 0 1-3-5.2z" />
    <path d="M7 15h3" />
  </svg>
);
