import type { Metadata } from "next";

import { JsonLd } from "@/components/json-ld";
import { NPM_URL, REPO_URL, SITE_NAME, SITE_URL } from "@/lib/site";

import {
  HomeCta,
  How,
  Limits,
  REQUEST_ACCESS,
  SpendHero,
  Tag,
} from "./_matrix/home";
import { Agents, Providers, Swap } from "./_matrix/sdk";
import { DotStrip, Foot, Nav, Page } from "./_matrix/ui";

/*
 * One visual system: every graphic is an LED dot matrix, every headline is
 * set in dots, every band sits in one ruled column. The page leads with
 * per-customer spend tracking and caps; the open-source SDK has one section.
 */

const TITLE = "Sandbox SDK: track and cap sandbox spend per customer";
const DESCRIPTION =
  "Tag each sandbox create with your customer's ID, see estimated spend per customer, and refuse new sandboxes when a customer hits its budget. Built on sbox-sdk, the open-source TypeScript sandbox SDK. Bring your own provider keys.";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  description: DESCRIPTION,
  openGraph: {
    description: DESCRIPTION,
    images: [
      {
        alt: "Sandbox SDK: sandbox spend per customer",
        height: 630,
        url: "/og/home.png",
        width: 1200,
      },
    ],
    siteName: SITE_NAME,
    title: TITLE,
    type: "website",
    url: "/",
  },
  title: { absolute: TITLE },
  twitter: {
    description: DESCRIPTION,
    images: ["/og/home.png"],
    title: TITLE,
  },
};

const LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebSite",
      alternateName: ["sbox-sdk", "sbox SDK", "sbox"],
      name: SITE_NAME,
      url: `${SITE_URL}/`,
    },
    {
      "@type": "SoftwareSourceCode",
      alternateName: "sbox-sdk",
      codeRepository: REPO_URL,
      description:
        "Open-source TypeScript SDK for code sandboxes, with one API across providers, routing and failover. Bring your own provider keys.",
      license: "https://opensource.org/licenses/MIT",
      name: SITE_NAME,
      programmingLanguage: "TypeScript",
      runtimePlatform: "Node.js",
      sameAs: [REPO_URL, NPM_URL],
      url: `${SITE_URL}/`,
    },
  ],
};

const LINKS = [
  ["How it works", "#how"],
  ["SDK", "#sdk"],
  ["Docs", "/general/overview"],
  ["Cloud", "/cloud"],
] as const;

const Home = () => (
  <Page>
    <JsonLd data={LD} />
    <Nav
      brand="sbox"
      cta={["Request access", REQUEST_ACCESS]}
      home="/"
      links={LINKS}
    />
    <main>
      <SpendHero />
      <DotStrip />
      <How />
      <Tag />
      <Limits />
      <DotStrip />
      <Swap />
      <Providers />
      <Agents />
      <HomeCta />
    </main>
    <Foot
      blurb="Track and cap sandbox spend for each of your customers. The SDK underneath is open source and MIT licensed."
      cols={[
        [
          "Docs",
          [
            ["Overview", "/general/overview"],
            ["Installation", "/general/installation"],
            ["API reference", "/api/client"],
            ["Errors", "/general/errors"],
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
        [
          "Project",
          [
            ["GitHub", "https://github.com/vivek-k3/sbox-sdk"],
            ["npm", "https://www.npmjs.com/package/sbox-sdk"],
            ["sbox cloud", "/cloud"],
          ],
        ],
      ]}
      wordmark="sbox"
    />
  </Page>
);

export default Home;
