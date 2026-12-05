import type { MetadataRoute } from "next";

import { SITE_URL } from "@/lib/site";
import { source } from "@/lib/source";

const sitemap = (): MetadataRoute.Sitemap => [
  { changeFrequency: "weekly", priority: 1, url: `${SITE_URL}/` },
  { changeFrequency: "weekly", priority: 0.9, url: `${SITE_URL}/cloud` },
  ...source.getPages().map((page) => ({
    changeFrequency: "weekly" as const,
    priority: page.url.startsWith("/general/") ? 0.8 : 0.6,
    url: `${SITE_URL}${page.url}`,
  })),
];

export default sitemap;
