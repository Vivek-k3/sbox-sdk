import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";

const withMDX = createMDX();

const generalPages = [
  "overview",
  "installation",
  "usage",
  "capabilities",
  "templates",
  "errors",
  "escape-hatch",
  "retries",
] as const;

const nextConfig: NextConfig = {
  redirects: () => [
    // One canonical host: the Vercel alias duplicates every page otherwise.
    {
      destination: "https://www.sbox-sdk.dev/:path*",
      has: [{ type: "host", value: "sbox-sdk.vercel.app" }],
      permanent: true,
      source: "/:path*",
    },
    { destination: "/general/overview", permanent: true, source: "/docs" },
    // Content lives at the site root; old /docs/... links keep working.
    { destination: "/:path*", permanent: true, source: "/docs/:path*" },
    { destination: "/adapters/memory", permanent: false, source: "/adapters" },
    { destination: "/api/client", permanent: false, source: "/api" },
    ...generalPages.map((page) => ({
      destination: `/general/${page}`,
      permanent: true,
      source: `/${page}`,
    })),
  ],
  rewrites: () => [
    { destination: "/llms.mdx/:path*", source: "/:path*.md" },
    {
      destination: "https://us-assets.i.posthog.com/static/:path*",
      source: "/ingest/static/:path*",
    },
    {
      destination: "https://us-assets.i.posthog.com/array/:path*",
      source: "/ingest/array/:path*",
    },
    {
      destination: "https://us.i.posthog.com/:path*",
      source: "/ingest/:path*",
    },
  ],
  skipTrailingSlashRedirect: true,
};

export default withMDX(nextConfig);
