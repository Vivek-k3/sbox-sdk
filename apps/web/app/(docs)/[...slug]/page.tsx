import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/page";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { PageActions } from "@/components/page-actions";
import { BETA_PROVIDERS } from "@/lib/capabilities";
import { getLLMText } from "@/lib/get-llm-text";
import { PROVIDER_ICONS } from "@/lib/icons";
import { SITE_NAME } from "@/lib/site";
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

const protocol = process.env.NODE_ENV === "production" ? "https" : "http";
const origin = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "localhost:3000";
const baseUrl = `${protocol}://${origin}`;

const githubContentBase =
  "https://github.com/sbox-sdk/sbox-sdk/blob/main/apps/web/content/docs";

const ARTICLE_SECTIONS = new Set(["guides", "compare"]);

interface PageProps {
  params: Promise<{ slug: string[] }>;
}

const Page = async ({ params }: PageProps) => {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) {
    notFound();
  }

  const MDX = page.data.body;
  const markdown = await getLLMText(page);
  const markdownUrl = `${page.url}.md`;

  const iconId =
    typeof page.data.icon === "string" ? page.data.icon : undefined;
  const TitleIcon = iconId ? PROVIDER_ICONS[iconId] : undefined;

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle className="flex items-center gap-2.5 font-semibold tracking-tight">
        {TitleIcon ? (
          <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/30">
            <TitleIcon className="size-5 text-foreground" />
          </span>
        ) : null}
        {page.data.title}
        {iconId && BETA_PROVIDERS.has(iconId) ? (
          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-medium text-amber-600 text-xs tracking-normal dark:text-amber-400">
            Beta
          </span>
        ) : null}
      </DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <PageActions
        githubUrl={`${githubContentBase}/${page.path}`}
        markdown={markdown}
        markdownAbsoluteUrl={`${baseUrl}${markdownUrl}`}
        markdownUrl={markdownUrl}
      />
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
};

export default Page;

export const generateStaticParams = () => source.generateParams();

export const generateMetadata = async ({
  params,
}: PageProps): Promise<Metadata> => {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) {
    notFound();
  }

  // Guides and comparisons are standalone articles, not reference docs.
  const section = page.url.split("/")[1] ?? "";
  const isArticle = ARTICLE_SECTIONS.has(section);
  const title = isArticle
    ? `${page.data.title} | ${SITE_NAME}`
    : `${page.data.title} | ${SITE_NAME} docs`;
  const ogAlt = isArticle ? page.data.title : "Sandbox SDK docs";
  return {
    alternates: { canonical: page.url },
    description: page.data.description,
    openGraph: {
      description: page.data.description,
      images: [
        {
          alt: ogAlt,
          height: 630,
          url: "/og/docs.png",
          width: 1200,
        },
      ],
      title,
      type: "article",
      url: page.url,
    },
    title: { absolute: title },
    twitter: {
      description: page.data.description,
      images: ["/og/docs.png"],
      title,
    },
  };
};
