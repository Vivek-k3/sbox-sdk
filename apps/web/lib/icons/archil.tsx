import type { SVGProps } from "react";

// Archil's brand mark (archil.com), embedded as an image.
export const ArchilIcon = (props: SVGProps<SVGSVGElement>) => (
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
      href="/providers/archil.svg"
      preserveAspectRatio="xMidYMid meet"
      width="24"
    />
  </svg>
);
