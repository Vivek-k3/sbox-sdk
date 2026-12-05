/** Structured data for search engines. `data` is static and ours. */
export const JsonLd = ({ data }: { data: Record<string, unknown> }) => (
  <script
    // biome-ignore lint/security/noDangerouslySetInnerHtml: static JSON-LD
    dangerouslySetInnerHTML={{
      __html: JSON.stringify(data).replaceAll("<", "\\u003c"),
    }}
    type="application/ld+json"
  />
);
