import type { MetadataRoute } from "next";

import { SITE_URL } from "@/lib/site";

const robots = (): MetadataRoute.Robots => ({
  host: SITE_URL,
  rules: [{ allow: "/", disallow: ["/api/chat", "/search"], userAgent: "*" }],
  sitemap: `${SITE_URL}/sitemap.xml`,
});

export default robots;
