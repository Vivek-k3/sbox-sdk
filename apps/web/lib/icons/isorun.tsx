import type { SVGProps } from "react";

// Isorun's brand mark, from the favicon at https://isorun.ai/favicon.svg (a
// triangle inscribed in a circle, stroked with currentColor).
export const IsorunIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="none"
    height="1em"
    stroke="currentColor"
    strokeLinecap="round"
    strokeLinejoin="round"
    strokeWidth="1.6"
    viewBox="0 0 24 24"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <circle cx="12" cy="12" r="9.5" />
    <path d="M12 2.5 L20.23 16.75 L3.77 16.75 Z" />
  </svg>
);
