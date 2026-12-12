import type * as FsModule from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type * as LegalModule from "./legal";

// One page is filled in and has a real effective date; the rest still carry
// placeholders. Only the filled page may be indexed, listed and linked.
vi.mock("./legal", async (importOriginal) => ({
  ...(await importOriginal<typeof LegalModule>()),
  LEGAL_EFFECTIVE: "1 January 2027",
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    readFileSync: ((file: string, ...rest: unknown[]) =>
      String(file).endsWith("/privacy.md")
        ? "# Privacy\n\nWe keep logs for 30 days.\n"
        : (actual.readFileSync as (...a: unknown[]) => unknown)(
            file,
            ...rest
          )) as typeof actual.readFileSync,
  };
});
vi.mock("@/lib/source", () => ({ source: { getPages: () => [] } }));

describe("a filled-in legal page", () => {
  it("is live: indexable, in the sitemap, linked from the footer", async () => {
    const { isLegalDraft, liveLegalDocs, liveLegalFooterLinks } =
      await import("./legal-status");
    expect(isLegalDraft("privacy")).toBe(false);
    expect(isLegalDraft("terms")).toBe(true);
    expect(liveLegalDocs().map((d) => d.slug)).toEqual(["privacy"]);
    expect(liveLegalFooterLinks()).toEqual([["Privacy", "/privacy"]]);

    const { default: sitemap } = await import("../app/sitemap");
    const legal = sitemap()
      .map((e) => e.url)
      .filter((u) =>
        /\/(terms|privacy|dpa|subprocessors|acceptable-use|security)$/u.test(u)
      );
    expect(legal).toEqual([expect.stringMatching(/\/privacy$/u)]);

    const { legalMetadata } = await import("../app/(site)/_legal/legal-page");
    expect(legalMetadata("privacy").robots).toBeUndefined();
    expect(legalMetadata("terms").robots).toEqual({
      follow: false,
      index: false,
    });
  });
});
