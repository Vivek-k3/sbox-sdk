import { getLatestVersion } from "@/lib/version";

import {
  Agents,
  Capabilities,
  CloudTeaser,
  Cta,
  Hero,
  Providers,
  Swap,
} from "./_matrix/sdk";
import { DotStrip, Foot, Nav, Page } from "./_matrix/ui";

/*
 * One visual system: every graphic is an LED dot matrix, every headline is
 * set in dots, every band sits in one ruled column.
 */

const LINKS = [
  ["Docs", "/general/overview"],
  ["Providers", "#providers"],
  ["Agents", "#agents"],
  ["Cloud", "/cloud"],
] as const;

const Home = () => (
  <Page>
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
      <Providers />
      <DotStrip />
      <Capabilities />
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
      wordmark="sbox"
    />
  </Page>
);

export default Home;
