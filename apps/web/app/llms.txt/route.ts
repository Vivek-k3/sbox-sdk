import { SITE_URL as SITE } from "@/lib/site";
import { source } from "@/lib/source";

export const revalidate = false;

const SECTION_TITLES: Record<string, string> = {
  adapters: "Adapters",
  ai: "AI agent tools",
  api: "API reference",
  general: "General",
  plugins: "Plugins",
};
const SECTION_ORDER = ["general", "adapters", "plugins", "ai", "api"];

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
    "> Track and cap sandbox spend for each of your end-customers. Coding agents, app builders and data agents start sandboxes in your own provider accounts on behalf of paying customers. With sbox Cloud you tag each create with your customer ID (`cloud({ customerId })`, sent as the `sbox-customer` header), see estimated spend per customer, refuse new creates when a customer hits a budget (`QuotaExceeded`), and get email and signed webhook alerts at 80% and 100%.",
    "",
    "Budgets are checks against estimated spend (run time times hourly rates) when a sandbox is created. Sandboxes that are already running keep running and keep accruing, and estimates can lag by up to about 60 seconds. sbox Cloud is invite-only for now; there is a Free plan, and Pro is $29 a month per workspace (per-customer caps and signed webhooks are on Pro).",
    "",
    "The open-source SDK, `sbox-sdk` (MIT), is the free way in: one TypeScript API across sandbox providers, with routing and failover between them, typed capability gating, one error taxonomy and tools for AI agent frameworks. We never sell compute: bring your own provider keys, and each provider bills you directly. The docs below cover the SDK.",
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
