import type { SVGProps } from "react";

/** Authored L glyph, not Luxor's official brand mark. */
export const LuxorIcon = (props: SVGProps<SVGSVGElement>) => (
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
    <path d="M6 4v16h13M10 4v12h9" />
  </svg>
);
