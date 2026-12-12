import { readFileSync } from "node:fs";
import path from "node:path";

import {
  LEGAL_DOCS,
  LEGAL_EFFECTIVE,
  LEGAL_FOOTER_LINKS,
  LEGAL_PLACEHOLDER,
  isDraftSource,
} from "./legal";
import type { LegalSlug } from "./legal";

/*
 * Which legal pages are still drafts. Server only: it reads the markdown in
 * `content/legal`, so routes, the sitemap and the footers decide from the
 * same text the page renders. Legal copy is the owner's; this never edits it.
 */

const sources = new Map<LegalSlug, string>();

export const legalSource = (slug: LegalSlug): string => {
  let source = sources.get(slug);
  if (source === undefined) {
    source = readFileSync(
      path.join(process.cwd(), "content/legal", `${slug}.md`),
      "utf-8"
    );
    sources.set(slug, source);
  }
  return source;
};

export const isLegalDraft = (slug: LegalSlug): boolean =>
  isDraftSource(legalSource(slug), LEGAL_EFFECTIVE);

/** Pages with no placeholder left: the only ones to index, list or link. */
export const liveLegalDocs = (): (typeof LEGAL_DOCS)[number][] =>
  LEGAL_DOCS.filter((doc) => !isLegalDraft(doc.slug));

/** Footer links for pages that are out of draft (none while all are drafts). */
export const liveLegalFooterLinks = (): [string, string][] => {
  const live = new Set<string>(liveLegalDocs().map((doc) => `/${doc.slug}`));
  return LEGAL_FOOTER_LINKS.filter(([, href]) => live.has(href)).map(
    ([label, href]) => [label, href]
  );
};

export { LEGAL_PLACEHOLDER };
