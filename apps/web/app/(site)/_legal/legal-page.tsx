import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import type { Metadata } from "next";
import type { ComponentProps, ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";

import { LEGAL_DOCS, LEGAL_EFFECTIVE, legalDoc } from "@/lib/legal";
import type { LegalSlug } from "@/lib/legal";
import {
  isLegalDraft,
  legalSource,
  liveLegalDocs,
  liveLegalFooterLinks,
} from "@/lib/legal-status";
import { SITE_NAME } from "@/lib/site";

import { Band, Foot, Label, Nav, Page, Title } from "../_matrix/ui";

/*
 * One template for the legal and security pages: the site's ruled column,
 * a dot-matrix title, then the markdown in `content/legal` as plain prose.
 */

const textOf = (node: ReactNode): string => {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(textOf).join("");
  }
  if (node && typeof node === "object" && "props" in node) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
};

const anchor = (children: ReactNode) =>
  textOf(children)
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "");

const PROSE = {
  a: ({ href = "", children }: ComponentProps<"a">) => (
    <a
      className="text-[#8da8ff] underline decoration-[#8da8ff]/40 underline-offset-2 transition-colors hover:decoration-[#8da8ff]"
      href={href}
      {...(href.startsWith("http")
        ? { rel: "noopener noreferrer", target: "_blank" }
        : {})}
    >
      {children}
    </a>
  ),
  code: (props: ComponentProps<"code">) => (
    <code
      className="border border-[#232327] bg-[#0e0e11] px-1 py-px font-mono text-[0.88em] text-[#d4d4da]"
      {...props}
    />
  ),
  h2: ({ children }: ComponentProps<"h2">) => (
    <h2
      className="mt-14 scroll-mt-24 text-[21px] font-medium tracking-[-0.01em] text-[#ededef] first:mt-0"
      id={anchor(children)}
    >
      {children}
    </h2>
  ),
  h3: ({ children }: ComponentProps<"h3">) => (
    <h3
      className="mt-9 scroll-mt-24 text-[16.5px] font-medium text-[#ededef]"
      id={anchor(children)}
    >
      {children}
    </h3>
  ),
  hr: () => <hr className="my-14 border-[#1c1c20]" />,
  li: (props: ComponentProps<"li">) => (
    <li className="pl-1 marker:text-[#4a4a52]" {...props} />
  ),
  ol: (props: ComponentProps<"ol">) => (
    <ol className="mt-4 list-decimal space-y-2 pl-5" {...props} />
  ),
  p: (props: ComponentProps<"p">) => <p className="mt-4" {...props} />,
  strong: (props: ComponentProps<"strong">) => (
    <strong className="font-medium text-[#ededef]" {...props} />
  ),
  table: (props: ComponentProps<"table">) => (
    <div className="mt-6 overflow-x-auto border border-[#1c1c20]">
      <table
        className="w-full min-w-[560px] border-collapse text-left text-[14px] leading-[1.55]"
        {...props}
      />
    </div>
  ),
  td: (props: ComponentProps<"td">) => (
    <td
      className="border-t border-[#1c1c20] px-4 py-3 align-top [&+td]:border-l"
      {...props}
    />
  ),
  th: (props: ComponentProps<"th">) => (
    <th
      className="bg-[#0e0e11] px-4 py-3 align-bottom font-mono text-[12px] font-normal text-[#6b6b75] [&+th]:border-l [&+th]:border-[#1c1c20]"
      {...props}
    />
  ),
  ul: (props: ComponentProps<"ul">) => (
    <ul className="mt-4 list-disc space-y-2 pl-5" {...props} />
  ),
};

const render = async (slug: LegalSlug) => {
  const source = legalSource(slug);
  const processor = remark().use(remarkGfm).use(remarkRehype);
  const tree = await processor.run(processor.parse(source));
  const body = toJsxRuntime(tree, {
    Fragment,
    components: PROSE,
    jsx,
    jsxs,
  });
  return { body, draft: isLegalDraft(slug) };
};

export const legalMetadata = (slug: LegalSlug): Metadata => {
  const doc = legalDoc(slug);
  return {
    alternates: { canonical: `/${slug}` },
    description: doc.description,
    // A draft is reachable by URL for review but must not be indexed.
    ...(isLegalDraft(slug) ? { robots: { follow: false, index: false } } : {}),
    openGraph: {
      description: doc.description,
      siteName: SITE_NAME,
      title: `${doc.title} | ${SITE_NAME}`,
      type: "article",
      url: `/${slug}`,
    },
    title: { absolute: `${doc.title} | ${SITE_NAME}` },
  };
};

const LINKS = [
  ["Docs", "/general/overview"],
  ["Cloud", "/cloud"],
  ["Security", "/security"],
] as const;

/**
 * The footer's Legal and Policies columns, listing only published pages.
 * A draft is reachable by URL for review but is never linked from the
 * footer; a column with no published page is left out.
 */
const footerColumns = (): [string, [string, string][]][] => {
  const live = new Set(liveLegalDocs().map((d) => d.slug));
  const links = (
    docs: readonly (typeof LEGAL_DOCS)[number][]
  ): [string, string][] =>
    docs
      .filter((d) => live.has(d.slug))
      .map((d): [string, string] => [d.nav, `/${d.slug}`]);
  const cols: [string, [string, string][]][] = [
    ["Legal", links(LEGAL_DOCS.slice(0, 3))],
    ["Policies", links(LEGAL_DOCS.slice(3))],
  ];
  return cols.filter(([, l]) => l.length > 0);
};

export const LegalPage = async ({ slug }: { slug: LegalSlug }) => {
  const doc = legalDoc(slug);
  const { body, draft } = await render(slug);
  return (
    <Page>
      <Nav
        brand="sbox"
        cta={["GitHub", "https://github.com/vivek-k3/sbox-sdk"]}
        home="/"
        links={LINKS}
      />
      <main>
        <div className="px-6 pt-16 pb-12 lg:px-12 lg:pt-24">
          <Label>legal</Label>
          <Title as="h1" className="mt-5" lines={[doc.title]} />
          <p className="mt-6 font-mono text-[12.5px] text-[#6b6b75]">
            {doc.dateLabel} {LEGAL_EFFECTIVE}
            {doc.note ? ` · ${doc.note}` : ""} · Sandbox Cloud is in invite-only
            beta
          </p>
          {draft ? (
            <p
              className="mt-6 inline-block border border-[#5c4a1f] bg-[#1a160c] px-3 py-2 font-mono text-[12.5px] text-[#e8c66a]"
              role="note"
            >
              Draft: not yet in effect.
            </p>
          ) : null}
        </div>
        <Band>
          <div className="grid lg:grid-cols-[220px_minmax(0,1fr)]">
            <nav
              aria-label="Legal pages"
              className="border-b border-[#1c1c20] px-6 py-6 lg:border-r lg:border-b-0 lg:py-10"
            >
              <ul className="flex flex-wrap gap-x-5 gap-y-2 lg:sticky lg:top-24 lg:flex-col lg:gap-3">
                {LEGAL_DOCS.map((d) => (
                  <li key={d.slug}>
                    <a
                      aria-current={d.slug === slug ? "page" : undefined}
                      className={`text-[14px] transition-colors ${d.slug === slug ? "text-[#ededef]" : "text-[#868691] hover:text-[#ededef]"}`}
                      href={`/${d.slug}`}
                    >
                      {d.nav}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
            <article className="max-w-[76ch] px-6 py-10 text-[15.5px] leading-[1.7] text-[#a0a0ab] lg:px-12 lg:py-14">
              {body}
            </article>
          </div>
        </Band>
      </main>
      <Foot
        blurb="One TypeScript API for every sandbox provider, and one key for all of them with sbox cloud."
        cols={[
          ...footerColumns(),
          [
            "Contact",
            [
              ["Support", "mailto:support@sbox-sdk.dev"],
              ["Privacy", "mailto:privacy@sbox-sdk.dev"],
              ["Security", "mailto:security@sbox-sdk.dev"],
            ],
          ],
        ]}
        legal={liveLegalFooterLinks()}
        wordmark="sbox"
      />
    </Page>
  );
};
