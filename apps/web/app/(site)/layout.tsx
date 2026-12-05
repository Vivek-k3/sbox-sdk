import { Doto, Inter } from "next/font/google";
import type { ReactNode } from "react";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

/* Doto: a dot-matrix display face. ROND at 100 gives round LED dots. */
const doto = Doto({
  axes: ["ROND"],
  subsets: ["latin"],
  variable: "--font-doto",
  weight: "variable",
});

// The hero headline powers on in CSS so it never waits for hydration.
const FLICKER = `
@keyframes sbox-flicker { 0% { opacity: 0 } 30% { opacity: 1 } 55% { opacity: .4 } 100% { opacity: 1 } }
.sbox-flicker { animation: sbox-flicker .5s linear both }
@media (prefers-reduced-motion: reduce) { .sbox-flicker { animation: none } }
`;

const Layout = ({ children }: { children: ReactNode }) => (
  <div className={`${inter.variable} ${doto.variable}`}>
    {/* biome-ignore lint/security/noDangerouslySetInnerHtml: static keyframes */}
    <style dangerouslySetInnerHTML={{ __html: FLICKER }} />
    {children}
  </div>
);

export default Layout;
