import { readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LEGAL_DOCS, LEGAL_EFFECTIVE, isDraftSource } from "./legal";
import type { LegalSlug } from "./legal";
import {
  isLegalDraft,
  legalSource,
  liveLegalDocs,
  liveLegalFooterLinks,
} from "./legal-status";

// The real docs source needs generated fumadocs output; the sitemap test only
// cares about the legal entries.
vi.mock("@/lib/source", () => ({ source: { getPages: () => [] } }));

const FILLED = "2026-01-01";

describe("isDraftSource", () => {
  it("flags `owner to fill` placeholders", () => {
    expect(
      isDraftSource("Acme [LEGAL ENTITY NAME — owner to fill]", FILLED)
    ).toBe(true);
    expect(isDraftSource("owner to fill", FILLED)).toBe(true);
  });

  it("flags [CONFIRM] tags", () => {
    expect(isDraftSource("We keep logs for 30 days. [CONFIRM]", FILLED)).toBe(
      true
    );
  });

  it("is not a draft once nothing is left to fill", () => {
    expect(isDraftSource("We keep logs for 30 days.", FILLED)).toBe(false);
    expect(isDraftSource("Please confirm your email.", FILLED)).toBe(false);
  });

  it("stays a draft while the effective date is a placeholder", () => {
    expect(isDraftSource("All filled in.")).toBe(true);
    expect(isDraftSource("All filled in.", LEGAL_EFFECTIVE)).toBe(true);
  });
});

describe("legal content", () => {
  it("has a markdown file for every listed page, and none unlisted", () => {
    const files = readdirSync(path.join(process.cwd(), "content/legal"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/u, ""))
      .toSorted();
    expect(files).toEqual(LEGAL_DOCS.map((d) => d.slug).toSorted());
  });

  it("drafts follow the text on disk", () => {
    for (const doc of LEGAL_DOCS) {
      expect(isLegalDraft(doc.slug)).toBe(isDraftSource(legalSource(doc.slug)));
    }
  });
});

describe("hiding drafts", () => {
  const live: LegalSlug[] = liveLegalDocs().map((d) => d.slug);
  const drafts = LEGAL_DOCS.map((d) => d.slug).filter((s) => !live.includes(s));

  it("lists only pages without a placeholder", () => {
    for (const slug of live) {
      expect(isLegalDraft(slug)).toBe(false);
    }
    for (const slug of drafts) {
      expect(isLegalDraft(slug)).toBe(true);
    }
  });

  it("drops drafts from the footer links", () => {
    const hrefs = liveLegalFooterLinks().map(([, href]) => href);
    for (const slug of drafts) {
      expect(hrefs).not.toContain(`/${slug}`);
    }
  });

  it("keeps drafts out of the sitemap", async () => {
    const { default: sitemap } = await import("../app/sitemap");
    const urls = sitemap().map((entry) => entry.url);
    for (const slug of drafts) {
      expect(urls.some((u) => u.endsWith(`/${slug}`))).toBe(false);
    }
    for (const slug of live) {
      expect(urls.some((u) => u.endsWith(`/${slug}`))).toBe(true);
    }
  });

  it("marks drafts noindex and nofollow, and leaves live pages indexable", async () => {
    const { legalMetadata } = await import("../app/(site)/_legal/legal-page");
    for (const doc of LEGAL_DOCS) {
      const { robots } = legalMetadata(doc.slug);
      if (isLegalDraft(doc.slug)) {
        expect(robots).toEqual({ follow: false, index: false });
      } else {
        expect(robots).toBeUndefined();
      }
    }
  });
});
