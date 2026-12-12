import type { Metadata } from "next";

import { JsonLd } from "@/components/json-ld";
import { liveLegalFooterLinks } from "@/lib/legal-status";
import { NPM_URL, REPO_URL, SITE_NAME, SITE_URL } from "@/lib/site";
import { getLatestVersion } from "@/lib/version";

import {
  Agents,
  CloudTeaser,
  Cta,
  Hero,
  Pillars,
  Providers,
  Swap,
} from "./_matrix/sdk";
import { DotStrip, Foot, Nav, Page } from "./_matrix/ui";

/*
 * One visual system: every graphic is an LED dot matrix, every headline is
 * set in dots, every band sits in one ruled column. The page leads with the
 * SDK: one API for every sandbox provider. sbox cloud comes last.
 */

const TITLE = "Sandbox SDK: one TypeScript API for every sandbox provider";
const DESCRIPTION =
  "One TypeScript API for every sandbox provider. Swap providers in one line; route and fail over between them. Open source, with typed tools for AI agents.";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  description: DESCRIPTION,
  openGraph: {
    description: DESCRIPTION,
    images: [
      {
        alt: "Sandbox SDK: one API, every sandbox",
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
        "One TypeScript API for every sandbox provider. Swap providers in one line; route and fail over between them.",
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
  ["Docs", "/general/overview"],
  ["Providers", "#providers"],
  ["Agents", "#agents"],
  ["Cloud", "/cloud"],
] as const;

const Home = () => (
  <Page>
    <JsonLd data={LD} />
    <Nav
      brand="sbox"
      cta={["GitHub", "https://github.com/vivek-k3/sbox-sdk"]}
      home="/"
      links={LINKS}
    />
    <main>
      <Hero version={getLatestVersion()} />
      <DotStrip />
      <Swap />
      <Pillars />
      <DotStrip />
      <Providers />
      <Agents />
      <DotStrip />
      <CloudTeaser />
      <Cta />
    </main>
    <Foot
      blurb="One TypeScript API for every sandbox provider. Open source, MIT licensed."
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
      legal={liveLegalFooterLinks()}
      wordmark="sbox"
    />
  </Page>
);

export default Home;
