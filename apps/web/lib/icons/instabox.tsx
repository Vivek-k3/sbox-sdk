import type { SVGProps } from "react";

// Authored machine glyph, not an official brand mark.
export const InstaboxIcon = (props: SVGProps<SVGSVGElement>) => (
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
    <rect x="3" y="4" width="18" height="13" rx="2" />
    <path d="m7 8 3 3-3 3m6 0h4M9 21h6m-3-4v4" />
  </svg>
);
