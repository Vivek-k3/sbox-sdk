import type { SVGProps } from "react";

// Rivet's brand mark (rivet.dev/_astro/icon-white.3ffc65c4.svg), which agentOS
// ships under: it has no mark of its own. Monochrome, so it's inlined with
// `currentColor`; the dark tile behind it is dropped and the view box is
// cropped to the outline.
export const AgentOsIcon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="none"
    height="1em"
    viewBox="14 14 100 100"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <rect
      height="91.5"
      rx="25.75"
      stroke="currentColor"
      strokeWidth="8.5"
      width="91.5"
      x="18.25"
      y="18.25"
    />
    <path
      clipRule="evenodd"
      d="M57.694 43.098c0-.622-.505-1.126-1.127-1.126h-8.444a5.114 5.114 0 0 0-5.112 5.111v33.824a5.114 5.114 0 0 0 5.112 5.112h8.444c.622 0 1.127-.505 1.127-1.127V43.098Zm24.424 27.869c-1.238-2.222-4.047-4.026-6.27-4.026H62.923c-.684 0-.93.555-.549 1.239l7.703 13.822c1.239 2.223 4.048 4.026 6.27 4.026h12.927c.683 0 .93-.555.548-1.239l-7.703-13.822Zm.538-18.718c0-5.672-4.605-10.277-10.277-10.277H63.31a1.21 1.21 0 0 0-1.209 1.209v18.137c0 .667.542 1.209 1.21 1.209h9.068c5.672 0 10.277-4.605 10.277-10.278Z"
      fill="currentColor"
      fillRule="evenodd"
    />
  </svg>
);
