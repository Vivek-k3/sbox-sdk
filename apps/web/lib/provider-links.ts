/**
 * Official website / docs / source links per adapter, shown on each adapter
 * page via `<ProviderLinks>`. The in-memory provider has no external home.
 */

export interface ProviderLink {
  label: string;
  href: string;
}

export const PROVIDER_LINKS: Record<string, ProviderLink[]> = {
  agent37: [
    { href: "https://www.agent37.com", label: "Website" },
    { href: "https://www.agent37.com/docs", label: "Docs" },
    { href: "https://github.com/agent37-platform/templates", label: "GitHub" },
  ],
  agentos: [
    { href: "https://rivet.dev/agentos", label: "Website" },
    { href: "https://rivet.dev/agentos/docs/embedded", label: "Docs" },
    { href: "https://github.com/rivet-dev/agentos", label: "GitHub" },
    {
      href: "https://www.npmjs.com/package/@rivet-dev/agentos-core",
      label: "npm",
    },
  ],
  archil: [
    { href: "https://archil.com", label: "Website" },
    {
      href: "https://docs.archil.com/compute/sandboxes/introduction",
      label: "Docs",
    },
    { href: "https://github.com/archil-data/archil-sdk", label: "GitHub" },
  ],
  "aws-lambda": [
    {
      href: "https://aws.amazon.com/lambda/lambda-microvms/",
      label: "Website",
    },
    {
      href: "https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html",
      label: "Docs",
    },
  ],
  baseten: [
    { href: "https://www.baseten.co", label: "Website" },
    { href: "https://docs.baseten.co/sandboxes/overview", label: "Docs" },
    { href: "https://github.com/basetenlabs/baseten-js", label: "GitHub" },
  ],
  beam: [
    { href: "https://www.beam.cloud", label: "Website" },
    { href: "https://docs.beam.cloud/v2/sandbox/overview", label: "Docs" },
    { href: "https://github.com/beam-cloud/beta9", label: "GitHub" },
  ],
  blaxel: [
    { href: "https://blaxel.ai", label: "Website" },
    { href: "https://docs.blaxel.ai", label: "Docs" },
    { href: "https://github.com/blaxel-ai/sdk-typescript", label: "GitHub" },
  ],
  boat: [
    { href: "https://boat.dev", label: "Website" },
    { href: "https://docs.boat.dev", label: "Docs" },
    { href: "https://www.npmjs.com/package/@boatdev/sdk", label: "SDK" },
  ],
  boxd: [
    { href: "https://boxd.sh", label: "Website" },
    { href: "https://docs.boxd.sh/reference/typescript-sdk", label: "Docs" },
    { href: "https://github.com/boxd-sh/self-host", label: "Self-host" },
  ],
  buddy: [
    { href: "https://buddy.works/sandboxes", label: "Website" },
    { href: "https://buddy.works/docs/sandboxes/sdk", label: "SDK docs" },
    { href: "https://buddy.works/docs/api/sandboxes", label: "API reference" },
    { href: "https://github.com/buddy/sandbox-sdk", label: "GitHub" },
  ],
  cloudflare: [
    { href: "https://www.cloudflare.com", label: "Website" },
    { href: "https://developers.cloudflare.com/containers/", label: "Docs" },
    { href: "https://github.com/cloudflare/sandbox-sdk", label: "GitHub" },
  ],
  codesandbox: [
    { href: "https://codesandbox.io", label: "Website" },
    { href: "https://codesandbox.io/docs/sdk", label: "Docs" },
    { href: "https://github.com/codesandbox/codesandbox-sdk", label: "GitHub" },
  ],
  daytona: [
    { href: "https://www.daytona.io", label: "Website" },
    { href: "https://www.daytona.io/docs", label: "Docs" },
    { href: "https://github.com/daytonaio/daytona", label: "GitHub" },
  ],
  docker: [
    {
      href: "https://docs.docker.com/reference/api/engine/",
      label: "Engine API",
    },
    { href: "https://orbstack.dev", label: "OrbStack" },
  ],
  e2b: [
    { href: "https://e2b.dev", label: "Website" },
    { href: "https://e2b.dev/docs", label: "Docs" },
    { href: "https://github.com/e2b-dev/E2B", label: "GitHub" },
  ],
  fly: [
    { href: "https://fly.io", label: "Website" },
    { href: "https://fly.io/docs/machines/", label: "Docs" },
    { href: "https://fly.io/docs/machines/api/", label: "Machines API" },
  ],
  freestyle: [
    { href: "https://www.freestyle.sh", label: "Website" },
    { href: "https://www.freestyle.sh/docs", label: "Docs" },
  ],
  instabox: [
    { href: "https://instabox.sh", label: "Website" },
    { href: "https://instabox.sh/docs/start.md", label: "Docs" },
    {
      href: "https://www.npmjs.com/package/@insforge/instabox-sdk",
      label: "SDK",
    },
  ],
  isorun: [
    { href: "https://isorun.ai", label: "Website" },
    { href: "https://docs.isorun.ai", label: "Docs" },
    { href: "https://docs.isorun.ai/api-reference", label: "API" },
  ],
  luxor: [
    { href: "https://luxor.ai", label: "Website" },
    { href: "https://luxor.ai/docs/sandbox/sdk", label: "Docs" },
    { href: "https://github.com/LuxorLabs/tenki-sdk-es", label: "GitHub" },
  ],
  maritime: [
    { href: "https://maritime.sh", label: "Website" },
    { href: "https://maritime.sh/docs/ephemeral-sandboxes", label: "Docs" },
    { href: "https://github.com/maritime-sh/maritime-sdk", label: "GitHub" },
  ],
  microsandbox: [
    { href: "https://microsandbox.dev", label: "Website" },
    {
      href: "https://docs.microsandbox.dev/sdk/typescript/sandbox",
      label: "Docs",
    },
    {
      href: "https://github.com/superradcompany/microsandbox",
      label: "GitHub",
    },
  ],
  "microsandbox-cloud": [
    { href: "https://microsandbox.dev", label: "Website" },
    {
      href: "https://docs.microsandbox.dev/cloud/limitations",
      label: "Cloud limitations",
    },
    {
      href: "https://github.com/superradcompany/microsandbox",
      label: "GitHub",
    },
  ],
  modal: [
    { href: "https://modal.com", label: "Website" },
    { href: "https://modal.com/docs", label: "Docs" },
  ],
  morph: [
    { href: "https://www.morph.so", label: "Website" },
    { href: "https://cloud.morph.so/docs", label: "Docs" },
    {
      href: "https://github.com/morph-labs/morph-typescript-sdk",
      label: "GitHub",
    },
  ],
  northflank: [
    { href: "https://northflank.com", label: "Website" },
    {
      href: "https://northflank.com/docs/v1/application/sandboxes/sandboxes-on-northflank",
      label: "Docs",
    },
    {
      href: "https://github.com/northflank/northflank-js-client",
      label: "GitHub",
    },
  ],
  railway: [
    { href: "https://railway.com", label: "Website" },
    { href: "https://docs.railway.com/sandboxes", label: "Docs" },
  ],
  runloop: [
    { href: "https://www.runloop.ai", label: "Website" },
    { href: "https://docs.runloop.ai", label: "Docs" },
    { href: "https://github.com/runloopai/api-client-ts", label: "GitHub" },
  ],
  sprites: [
    { href: "https://docs.fly.io/sprites/", label: "Docs" },
    { href: "https://github.com/superfly/sprites-js", label: "GitHub" },
  ],
  styne: [
    { href: "https://styne.ai/sandboxes", label: "Website" },
    { href: "https://docs.styne.ai", label: "Docs" },
  ],
  superserve: [
    { href: "https://superserve.ai", label: "Website" },
    { href: "https://docs.superserve.ai", label: "Docs" },
  ],
  tensorlake: [
    { href: "https://tensorlake.ai", label: "Website" },
    { href: "https://docs.tensorlake.ai", label: "Docs" },
  ],
  together: [
    {
      href: "https://docs.together.ai/docs/together-code-sandbox",
      label: "Docs",
    },
    {
      href: "https://github.com/togethercomputer/together-sandbox",
      label: "GitHub",
    },
  ],
  "upstash-box": [
    { href: "https://upstash.com/box", label: "Website" },
    { href: "https://upstash.com/docs/box/overall/quickstart", label: "Docs" },
    { href: "https://github.com/upstash/box", label: "GitHub" },
  ],
  vercel: [
    { href: "https://vercel.com", label: "Website" },
    { href: "https://vercel.com/docs/vercel-sandbox", label: "Docs" },
  ],
};
