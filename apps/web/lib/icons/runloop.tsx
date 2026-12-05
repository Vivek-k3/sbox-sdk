import type { SVGProps } from "react";

// Runloop's brand mark (the runloop.ai webclip). Runloop publishes no vector logo, so
// the official raster is embedded as an asset.
export const RunloopIcon = (props: SVGProps<SVGSVGElement>) => (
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
      href="/providers/runloop.png"
      preserveAspectRatio="xMidYMid meet"
      style={{ clipPath: "inset(0 round 5px)" }}
      width="24"
    />
  </svg>
);
