import type { SVGProps } from "react";

// Styne's brand mark, from the favicon at https://styne.ai/icon.svg (the site's
// header draws the same path with currentColor).
export const StyneIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="currentColor"
    height="1em"
    viewBox="-7.308 -7.308 276.98 276.98"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <path
      clipRule="evenodd"
      d="M94.697 18.14A61.936 61.936 0 0 1 200.428 61.935A61.936 61.936 0 0 1 244.224 167.666L167.667 244.223A61.936 61.936 0 0 1 61.936 200.428A61.936 61.936 0 0 1 18.14 94.697L94.697 18.14ZM61.936 61.935L200.428 61.935L200.428 200.428L61.936 200.428Z"
      fillRule="evenodd"
    />
  </svg>
);
