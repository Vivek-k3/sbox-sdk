import type { SVGProps } from "react";

// Authored sailboat glyph, not Maritime's brand mark.
export const MaritimeIcon = (props: SVGProps<SVGSVGElement>) => (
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
    <path d="M12 3v13H4L12 3ZM15 6l5 10h-5V6ZM3 19h18l-3 3H6l-3-3Z" />
  </svg>
);
