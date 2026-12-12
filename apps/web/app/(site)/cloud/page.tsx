import type { Metadata } from "next";

import { JsonLd } from "@/components/json-ld";
import { liveLegalFooterLinks } from "@/lib/legal-status";
import { CLOUD_NAME, SITE_URL } from "@/lib/site";

import {
  CloudCta,
  CloudHero,
  Guards,
  How,
  Outage,
  Pricing,
  REQUEST_ACCESS,
  Routing,
  SIGN_IN,
  Spec,
  Spend,
  Usage,
} from "../_matrix/cloud";
import { DotStrip, Foot, Nav, Page } from "../_matrix/ui";

/* sbox cloud, set on the same dot-matrix panel as the SDK site. */

const description =
  "Sandbox Cloud (sbox cloud): one key for every sandbox provider, with routing, failover and usage in one place. Bring your own provider keys; each provider bills you directly.";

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
  ["Spend", "#spend"],
  ["Security", "#security"],
  ["Pricing", "#pricing"],
  ["SDK", "/"],
] as const;

const Cloud = () => (
  <Page>
    <JsonLd data={LD} />
    <Nav
      brand="sbox cloud"
      cta={["Request access", REQUEST_ACCESS]}
      home="/cloud"
      links={LINKS}
      signIn={["Sign in", SIGN_IN]}
    />
    <main>
      <CloudHero />
      <DotStrip />
      <How />
      <Routing />
      <Outage />
      <Usage />
      <DotStrip />
      <Spend />
      <Guards />
      <Pricing />
      <Spec />
      <CloudCta />
    </main>
    <Foot
      blurb="One key for every sandbox provider, with routing, failover and usage in one place."
      cols={[
        [
          "sbox cloud",
          [
            ["How it works", "#how"],
            ["Routing", "#routing"],
            ["Pricing", "#pricing"],
            ["Sign in", SIGN_IN],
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
      legal={liveLegalFooterLinks()}
      wordmark="cloud"
    />
  </Page>
);

export default Cloud;
