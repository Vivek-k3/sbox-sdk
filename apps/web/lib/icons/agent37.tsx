import type { SVGProps } from "react";

// Agent37's brand mark, the official SVG from agent37.com/logo.svg (the same
// mark as the site header's /192.png). Monochrome, so it uses `currentColor`.
export const Agent37Icon = (props: SVGProps<SVGSVGElement>) => (
  <svg
    aria-hidden="true"
    fill="none"
    height="1em"
    stroke="currentColor"
    strokeWidth="12.46"
    viewBox="0 0 512 512"
    width="1em"
    xmlns="http://www.w3.org/2000/svg"
    {...props}
  >
    <path d="M226.31 69.18 L280.18 69.18 L442.82 231.82 L442.82 278.38 L284.11 437.1 L230.73 437.1 L68.93 275.3 L68.93 226.56 Z" />
    <path d="M281.22 70.22 L126.17 225.26 L256.67 355.76" />
    <path d="M73.6 221.89 L232.07 380.36 L354.43 258" />
    <path d="M230.19 436.56 L381.59 285.16 L249.23 152.8" />
    <path d="M438.45 282.76 L278.86 123.17 L151.47 250.56" />
  </svg>
);
