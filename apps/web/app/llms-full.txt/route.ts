import { getLLMText } from "@/lib/get-llm-text";
import { source } from "@/lib/source";

export const revalidate = false;

// What sbox is for, ahead of the docs.
const INTRO = `# Sandbox SDK (sbox)

Track and cap sandbox spend for each of your end-customers. If your coding agents, app builders or data agents start sandboxes in your own provider accounts on behalf of paying customers, sbox Cloud lets you tag each create with your customer ID (\`cloud({ customerId })\`, sent as the \`sbox-customer\` header), see estimated spend per customer, refuse new creates when a customer hits a budget (\`QuotaExceeded\`), and get email and signed webhook alerts at 80% and 100%.

Budgets are checks against estimated spend (run time times hourly rates) when a sandbox is created. Sandboxes that are already running keep running and keep accruing, and estimates can lag by up to about 60 seconds. sbox Cloud is invite-only for now. There is a Free plan; Pro is $29 a month per workspace and adds per-customer caps and signed webhooks.

The open-source SDK, \`sbox-sdk\` (MIT), is the free way in: one TypeScript API across sandbox providers, with routing and failover between them. We never sell compute: bring your own provider keys, and each provider bills you directly. The rest of this file is the SDK documentation.`;

// The entire documentation concatenated as one markdown file, for pasting into
// an LLM context window.
export const GET = async () => {
  const pages = source.getPages();
  const texts = await Promise.all(pages.map((page) => getLLMText(page)));

  return new Response([INTRO, ...texts].join("\n\n---\n\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
