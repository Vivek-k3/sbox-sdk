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
import { SITE_NAME, SITE_URL } from "@/lib/site";
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

// Host-agnostic (Vercel and Cloudflare Workers): the canonical origin in
// production, the dev server otherwise.
const baseUrl =
  process.env.NODE_ENV === "production" ? SITE_URL : "http://localhost:3000";

const githubContentBase =
  "https://github.com/sbox-sdk/sbox-sdk/blob/main/apps/web/content/docs";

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

  const title = `${page.data.title} | ${SITE_NAME} docs`;
  return {
    alternates: { canonical: page.url },
    description: page.data.description,
    openGraph: {
      description: page.data.description,
      images: [
        {
          alt: "Sandbox SDK docs",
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
