import type { SVGProps } from "react";

// Authored glyph (not a brand mark) for Rivet agentOS: a hexagon around a
// small terminal prompt. `currentColor`, matching the other provider icons.
export const AgentOsIcon = (props: SVGProps<SVGSVGElement>) => (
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
    <path d="M12 2.5 20.5 7.25v9.5L12 21.5l-8.5-4.75v-9.5z" />
    <path d="m8.5 9.5 2.5 2.5-2.5 2.5M12.5 15h3" />
  </svg>
);
