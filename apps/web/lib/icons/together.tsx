import type { SVGProps } from "react";

// Together AI's brand mark (the three circles from together.ai's nav logo). Together
// Sandbox has no mark of its own. Multi-colour, so embedded as an asset.
export const TogetherIcon = (props: SVGProps<SVGSVGElement>) => (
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
      href="/providers/together.svg"
      preserveAspectRatio="xMidYMid meet"
      width="24"
    />
  </svg>
);
