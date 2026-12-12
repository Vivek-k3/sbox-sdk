import type { MetadataRoute } from "next";

import { liveLegalDocs } from "@/lib/legal-status";
import { SITE_URL } from "@/lib/site";
import { source } from "@/lib/source";

// Concept pages, guides and comparisons rank above per-adapter reference.
const PRIORITY_SECTION = /^\/(general|guides|compare)\//u;

const sitemap = (): MetadataRoute.Sitemap => [
  { changeFrequency: "weekly", priority: 1, url: `${SITE_URL}/` },
  { changeFrequency: "weekly", priority: 0.9, url: `${SITE_URL}/cloud` },
  ...source.getPages().map((page) => ({
    changeFrequency: "weekly" as const,
    priority: PRIORITY_SECTION.test(page.url) ? 0.8 : 0.6,
    url: `${SITE_URL}${page.url}`,
  })),
  // Drafts (any placeholder left) stay out until the owner fills them.
  ...liveLegalDocs().map((doc) => ({
    changeFrequency: "yearly" as const,
    priority: 0.3,
    url: `${SITE_URL}/${doc.slug}`,
  })),
];

export default sitemap;
