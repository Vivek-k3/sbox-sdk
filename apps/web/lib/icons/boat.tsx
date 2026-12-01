import type { SVGProps } from "react";

/** Authored boat glyph; not an official brand mark. */
export const BoatIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.6}
    aria-hidden="true"
    {...props}
  >
    <path
      d="M12 3v12M12 3 5 12h7M14 6l5 7h-5M3 16h18l-4 5H7z"
      strokeLinejoin="round"
    />
  </svg>
);
