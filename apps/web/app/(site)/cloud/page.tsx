import type { Metadata } from "next";

import {
  CloudCta,
  CloudHero,
  DASHBOARD,
  Guards,
  How,
  Routing,
  Spec,
} from "../_matrix/cloud";
import { DotStrip, Foot, Nav, Page } from "../_matrix/ui";

/* sbox cloud, set on the same dot-matrix panel as the SDK site. */

export const metadata: Metadata = {
  description:
    "One key for every sandbox provider. Bring your own keys; sbox routes, fails over and meters every call.",
  title: "sbox cloud",
};

const LINKS = [
  ["How it works", "#how"],
  ["Routing", "#routing"],
  ["Security", "#security"],
  ["SDK", "/"],
] as const;

const Cloud = () => (
  <Page>
    <Nav
      brand="sbox cloud"
      cta={["Get your key", DASHBOARD]}
      home="/cloud"
      links={LINKS}
    />
    <main>
      <CloudHero />
      <DotStrip />
      <How />
      <Routing />
      <DotStrip />
      <Guards />
      <Spec />
      <CloudCta />
    </main>
    <Foot
      blurb="One key for every sandbox provider. Bring your own keys; sbox routes, fails over and meters every call."
      cols={[
        [
          "sbox cloud",
          [
            ["How it works", "#how"],
            ["Routing", "#routing"],
            ["Dashboard", DASHBOARD],
          ],
        ],
        [
          "Open source",
          [
            ["sbox SDK", "/"],
            ["Docs", "/general/overview"],
            ["GitHub", "https://github.com/vivek-k3/sbox-sdk"],
          ],
        ],
        [
          "For agents",
          [
            ["Agent skills", "/general/skills"],
            ["llms.txt", "/llms.txt"],
            ["llms-full.txt", "/llms-full.txt"],
          ],
        ],
      ]}
      wordmark="cloud"
    />
  </Page>
);

export default Cloud;
