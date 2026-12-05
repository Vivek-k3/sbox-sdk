import type { SVGProps } from "react";

// Northflank's brand mark (northflank.com/images/logo/logo.svg). It's a multi-colour
// gradient, so the official SVG is embedded as an asset instead of `currentColor`.
export const NorthflankIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    height="1em"
    viewBox="0 0 24 24"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <image
      height="24"
      href="/providers/northflank.svg"
      preserveAspectRatio="xMidYMid meet"
      width="24"
    />
  </svg>
);
