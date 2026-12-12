/*
 * The legal and security pages. Their text lives in `content/legal/<slug>.md`;
 * this is the one list the routes, the side nav and the sitemap read.
 */

export const LEGAL_EFFECTIVE = "[EFFECTIVE DATE — owner to fill]";

/**
 * Unfilled `[… — owner to fill]` placeholders and `[CONFIRM]` tags mark text
 * the owner or counsel still has to settle.
 */
export const LEGAL_PLACEHOLDER = /owner to fill|\[CONFIRM\]/u;

/**
 * A page is a draft while its text (or its effective date) still has a
 * placeholder. Drafts show the banner, are `noindex`, stay out of the sitemap
 * and are not linked from site footers; they remain reachable by URL.
 */
export const isDraftSource = (
  source: string,
  effective: string = LEGAL_EFFECTIVE
): boolean =>
  LEGAL_PLACEHOLDER.test(source) || LEGAL_PLACEHOLDER.test(effective);

export interface LegalDoc {
  slug: string;
  /** Page heading and <title>. */
  title: string;
  /** Short name for the side nav and footers. */
  nav: string;
  description: string;
  /** "Effective" for agreements, "Last updated" for lists. */
  dateLabel: string;
  /** Extra line under the date, such as a version. */
  note?: string;
}

export const LEGAL_DOCS = [
  {
    dateLabel: "Effective",
    description:
      "The terms for using Sandbox Cloud (sbox cloud): accounts, provider costs, spend caps, plans, liability and termination.",
    nav: "Terms",
    slug: "terms",
    title: "Terms of Service",
  },
  {
    dateLabel: "Effective",
    description:
      "What personal data the sbox website, SDK telemetry and Sandbox Cloud collect, why, how long it's kept, and your rights.",
    nav: "Privacy",
    slug: "privacy",
    title: "Privacy Policy",
  },
  {
    dateLabel: "Effective",
    description:
      "The Data Processing Addendum for Sandbox Cloud customers, including SCCs and technical and organizational measures.",
    nav: "DPA",
    note: "Version 1.0",
    slug: "dpa",
    title: "Data Processing Addendum",
  },
  {
    dateLabel: "Last updated",
    description:
      "The third parties sbox uses to run Sandbox Cloud, the website and SDK telemetry, what data each processes, and where.",
    nav: "Subprocessors",
    slug: "subprocessors",
    title: "Subprocessors",
  },
  {
    dateLabel: "Effective",
    description:
      "What you can't do with Sandbox Cloud: provider abuse, attacks, illegal content and rate-limit evasion.",
    nav: "Acceptable use",
    slug: "acceptable-use",
    title: "Acceptable Use Policy",
  },
  {
    dateLabel: "Last updated",
    description:
      "How Sandbox Cloud protects your provider keys, what it stores, and how to report a vulnerability.",
    nav: "Security",
    slug: "security",
    title: "Security",
  },
] as const satisfies readonly LegalDoc[];

export type LegalSlug = (typeof LEGAL_DOCS)[number]["slug"];

export const legalDoc = (slug: LegalSlug): LegalDoc => {
  const doc = LEGAL_DOCS.find((d) => d.slug === slug);
  if (!doc) {
    throw new Error(`unknown legal page: ${slug}`);
  }
  return doc;
};

/**
 * The links a site footer carries once the page is out of draft. Pass them
 * through `liveLegalFooterLinks` (server only) before rendering.
 */
export const LEGAL_FOOTER_LINKS = [
  ["Terms", "/terms"],
  ["Privacy", "/privacy"],
  ["Security", "/security"],
] as const;
