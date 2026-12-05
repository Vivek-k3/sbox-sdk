import type { SVGProps } from "react";

// Microsandbox's brand mark (official purple dot logo), embedded as an image.
export const MicrosandboxIcon = (props: SVGProps<SVGSVGElement>) => (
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
      href="/providers/microsandbox.svg"
      preserveAspectRatio="xMidYMid meet"
      width="24"
    />
  </svg>
);
