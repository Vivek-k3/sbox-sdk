import { getLLMText } from "@/lib/get-llm-text";
import { source } from "@/lib/source";

export const revalidate = false;

// What sbox is for, ahead of the docs.
const INTRO = `# Sandbox SDK (sbox)

One TypeScript API for every sandbox provider. Swap providers in one line; route and fail over between them. \`sbox-sdk\` (MIT) puts every provider behind one \`Sandbox\` / \`SandboxClient\` interface, and every adapter passes a shared conformance suite. \`router()\` picks a provider by capability, cost or a custom strategy, and fails over only when a retry is safe (the error proves no sandbox was created, or the caller passed an idempotency key). Typed tool sets cover the Vercel AI SDK, Mastra, OpenAI Agents, Anthropic and LangChain, with an approval policy.

sbox Cloud is the hosted gateway: one sbox API key, provider keys encrypted server-side, routing and failover on the server, and usage and spend controls per workspace, project, key and end-customer (\`cloud({ customerId })\`). It is invite-only for now; there is a Free plan, and Pro is $29 a month per workspace (per-customer caps and signed webhooks are on Pro). Bring your own provider keys; each provider bills you directly. The rest of this file is the SDK documentation.`;

// The entire documentation concatenated as one markdown file, for pasting into
// an LLM context window.
export const GET = async () => {
  const pages = source.getPages();
  const texts = await Promise.all(pages.map((page) => getLLMText(page)));

  return new Response([INTRO, ...texts].join("\n\n---\n\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
