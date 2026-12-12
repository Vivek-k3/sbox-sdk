import type { Metadata } from "next";

import { JsonLd } from "@/components/json-ld";
import { CLOUD_NAME, SITE_URL } from "@/lib/site";

import {
  CloudCta,
  CloudHero,
  DASHBOARD,
  Guards,
  How,
  Outage,
  Routing,
  Spec,
} from "../_matrix/cloud";
import { DotStrip, Foot, Nav, Page } from "../_matrix/ui";

/* sbox cloud, set on the same dot-matrix panel as the SDK site. */

const description =
  "Sandbox Cloud (sbox cloud) is OpenRouter for sandboxes: one API key for every sandbox provider. Bring your own keys; it routes, fails over and meters every sandbox.";

export const metadata: Metadata = {
  alternates: { canonical: "/cloud" },
  description,
  openGraph: {
    description,
    images: [
      {
        alt: "Sandbox Cloud: one key, every sandbox",
        height: 630,
        url: "/og/cloud.png",
        width: 1200,
      },
    ],
    title: "Sandbox Cloud: one API key for every sandbox provider",
    url: "/cloud",
  },
  title: {
    absolute:
      "Sandbox Cloud: one API key for every sandbox provider | sbox cloud",
  },
  twitter: {
    description,
    images: ["/og/cloud.png"],
    title: "Sandbox Cloud: one API key for every sandbox provider",
  },
};

const LD = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  alternateName: ["sbox cloud", "sbox-cloud"],
  applicationCategory: "DeveloperApplication",
  description,
  name: CLOUD_NAME,
  operatingSystem: "Any",
  url: `${SITE_URL}/cloud`,
};

const LINKS = [
  ["How it works", "#how"],
  ["Routing", "#routing"],
  ["Outages", "#outages"],
  ["Security", "#security"],
  ["SDK", "/"],
] as const;

const Cloud = () => (
  <Page>
    <JsonLd data={LD} />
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
      <Outage />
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
