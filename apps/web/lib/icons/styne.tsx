import type { SVGProps } from "react";

// Authored glyph (not a brand mark) for Styne: a microVM with a fork branching
// off it, for sandboxes that copy themselves. `currentColor`, matching the
// other provider icons.
export const StyneIcon = (props: SVGProps<SVGSVGElement>) => (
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
    <rect height="8" rx="2" width="8" x="3" y="3" />
    <rect height="6" rx="1.5" width="6" x="15" y="15" />
    <path d="M7 11v3a4 4 0 0 0 4 4h4" />
    <path d="M11 7h4a3 3 0 0 1 3 3v5" />
  </svg>
);
