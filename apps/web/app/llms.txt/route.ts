import { SITE_URL as SITE } from "@/lib/site";
import { source } from "@/lib/source";

export const revalidate = false;

const SECTION_TITLES: Record<string, string> = {
  adapters: "Adapters",
  ai: "AI agent tools",
  api: "API reference",
  cloud: "Sandbox Cloud",
  compare: "Comparisons",
  general: "General",
  guides: "Guides",
  plugins: "Plugins",
};
const SECTION_ORDER = [
  "general",
  "guides",
  "compare",
  "adapters",
  "plugins",
  "ai",
  "api",
  "cloud",
];

export const GET = () => {
  const groups = new Map<string, string[]>();

  for (const page of source.getPages()) {
    const section = page.url.split("/").find(Boolean) ?? "general";
    const desc = page.data.description ? `: ${page.data.description}` : "";
    const line = `- [${page.data.title}](${SITE}/llms.mdx${page.url})${desc}`;
    const list = groups.get(section) ?? [];
    list.push(line);
    groups.set(section, list);
  }

  const sections = [...groups.keys()].toSorted((a, b) => {
    const ia = SECTION_ORDER.indexOf(a);
    const ib = SECTION_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const body = [
    "# Sandbox SDK (sbox)",
    "",
    "> One TypeScript API for every sandbox provider. Swap providers in one line; route and fail over between them. `sbox-sdk` (MIT) puts every provider behind one `Sandbox` / `SandboxClient` interface, and every adapter passes a shared conformance suite. `router()` picks a provider by capability, cost or a custom strategy, and fails over only when a retry is safe (the error proves no sandbox was created, or the caller passed an idempotency key). Typed tool sets cover the Vercel AI SDK, Mastra, OpenAI Agents, Anthropic and LangChain, with an approval policy. An MCP server (`sbox mcp`, `sbox-sdk/mcp`) gives MCP clients such as Claude Code, Cursor and Codex sandboxes on any provider.",
    "",
    "sbox Cloud is the hosted gateway: one sbox API key, provider keys encrypted server-side, routing and failover on the server, and usage and spend controls per workspace, project, key and end-customer (`cloud({ customerId })`). It is invite-only for now; there is a Free plan, and Pro is $29 a month per workspace (per-customer caps and signed webhooks are on Pro). Bring your own provider keys; each provider bills you directly. The docs below cover the SDK.",
    "",
    ...sections.flatMap((section) => [
      `## ${SECTION_TITLES[section] ?? section}`,
      "",
      ...(groups.get(section) ?? []),
      "",
    ]),
  ].join("\n");

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
