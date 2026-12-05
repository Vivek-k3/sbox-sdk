import type { SVGProps } from "react";

// boxd's brand mark (boxd.sh), recoloured to currentColor.
export const BoxdIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="currentColor"
    height="1em"
    viewBox="0 0 32 32"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <path
      d="M 2 0 L 26 0 A 2 2 0 0 1 28 2 L 28 26 A 2 2 0 0 1 26 28 L 7.6 28 A 2 2 0 0 1 5.6 26 L 5.6 24.4 A 2 2 0 0 0 3.6 22.4 L 2 22.4 A 2 2 0 0 1 0 20.4 L 0 2 A 2 2 0 0 1 2 0 Z"
      fill="currentColor"
    />
  </svg>
);
