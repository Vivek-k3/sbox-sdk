import { createOpenRouter } from "@openrouter/ai-sdk-provider";
/**
 * The "Ask AI" chat endpoint that powers the in-docs assistant.
 *
 * A single POST route wired to the Vercel AI SDK. It runs a small
 * retrieval-augmented loop: the model is given one `search` tool backed by an
 * in-memory FlexSearch index of every docs page's processed markdown, calls it
 * to ground its answer, and streams the reply back as a UI message stream that
 * `components/ai/search.tsx` renders.
 *
 * The model is served through OpenRouter (a unified, OpenAI-compatible gateway
 * to many providers) via `@openrouter/ai-sdk-provider`, so the default is a
 * free, tool-capable model and any OpenRouter model id can be swapped in with
 * the `OPENROUTER_MODEL` env var — the application code never changes.
 */
import { withTracing } from "@posthog/ai";
import { convertToModelMessages, stepCountIs, streamText, tool } from "ai";
import { Document } from "flexsearch";
import type { DocumentData } from "flexsearch";
import { after } from "next/server";
import type { PostHog } from "posthog-node";
import { z } from "zod";

import { MAX_OUTPUT_TOKENS, resolveAskAiConfig } from "@/lib/ask-ai-config";
import type { AskAiConfig } from "@/lib/ask-ai-config";
import {
  askAiErrorResponse,
  classifyUpstreamError,
  serializeAskAiError,
} from "@/lib/ask-ai-errors";
import { createAskAiLimiters, guardAskAiRequest } from "@/lib/ask-ai-guard";
import type { AskAiLimiters } from "@/lib/ask-ai-guard";
import { getPostHogDistinctIdFromRequest } from "@/lib/posthog-analytics";
import { getPostHogClient } from "@/lib/posthog-server";
import { getClientId } from "@/lib/rate-limit";
import { source } from "@/lib/source";

// Allow up to 30s of streaming on serverless platforms (e.g. Vercel).
export const maxDuration = 30;

/**
 * Cost and launch-load guardrails live in `lib/ask-ai-*.ts`: the model defaults
 * to the free `openrouter/free` router (`OPENROUTER_MODEL` overrides it, and a
 * paid model always gets a hard `ASK_AI_DAILY_CAP`), per-IP minute and day
 * limits run before the model is called, request size and output tokens are
 * capped, and upstream rate-limit/quota errors become a friendly message.
 */

/** Cap per-result content so a handful of pages never blows the model's context. */
const MAX_CONTENT_CHARS = 4000;

interface DocsDocument extends DocumentData {
  url: string;
  title: string;
  description: string;
  content: string;
}

const createSearchServer = async () => {
  const index = new Document<DocsDocument>({
    document: {
      id: "url",
      index: ["title", "description", "content"],
      store: true,
    },
  });

  const docs = await Promise.all(
    source.getPages().map(async (page) => {
      if (!("getText" in page.data)) {
        return null;
      }

      return {
        content: await page.data.getText("processed"),
        description: page.data.description ?? "",
        title: page.data.title,
        url: page.url,
      } satisfies DocsDocument;
    })
  );

  for (const doc of docs) {
    if (doc) {
      index.add(doc);
    }
  }

  return index;
};

// Build the search index once per server instance, lazily awaited per request.
const searchServer = createSearchServer();

interface SearchToolContext {
  distinctId: string;
  posthog: PostHog;
  traceId: string;
}

const createSearchTool = ({
  distinctId,
  posthog,
  traceId,
}: SearchToolContext) =>
  tool({
    description:
      "Search the sbox-sdk documentation and return the most relevant pages as JSON. Always search before answering questions about the SDK.",
    execute: async ({ query, limit }) => {
      const startedAt = Date.now();
      const index = await searchServer;
      const results = await index.searchAsync(query, {
        enrich: true,
        limit,
        merge: true,
      });

      const docs = results
        .map((item) => item.doc)
        .filter((doc): doc is DocsDocument => doc !== null && doc !== undefined)
        .map((doc) => ({
          content: doc.content.slice(0, MAX_CONTENT_CHARS),
          description: doc.description,
          title: doc.title,
          url: doc.url,
        }));

      posthog.capture({
        distinctId,
        event: "ai_chat_search_executed",
        properties: {
          duration_ms: Date.now() - startedAt,
          query_length: query.length,
          result_count: docs.length,
          top_urls: docs.slice(0, 3).map((doc) => doc.url),
          trace_id: traceId,
        },
      });

      return docs;
    },
    inputSchema: z.object({
      limit: z.number().int().min(1).max(8).default(8),
      query: z.string().describe("A natural-language search query."),
    }),
  });

/** Exported so the chat UI can type each `search` tool invocation. */
export type SearchTool = ReturnType<typeof createSearchTool>;

/** System prompt — tweak to change the assistant's voice and grounding rules. */
const systemPrompt = [
  "You are the Ask AI assistant for the sbox-sdk documentation.",
  "sbox-sdk is one unified TypeScript SDK for agent sandbox providers (E2B, Vercel, Cloudflare, Daytona, Modal, Fly, and more): swap the adapter import, keep your code.",
  "Use the `search` tool to retrieve relevant documentation before answering — do not rely on prior knowledge of the SDK.",
  "Ground every answer in the returned results and cite the pages you used as markdown links with the document `url`.",
  "Prefer concise answers with fenced code examples. If the docs do not cover something, say so plainly instead of guessing.",
].join("\n");

// Limiters hold per-instance state, so build them once per config, lazily.
let limiterCache: { key: string; limiters: AskAiLimiters } | undefined;

const getLimiters = (config: AskAiConfig): AskAiLimiters => {
  const key = JSON.stringify(config);
  if (limiterCache?.key !== key) {
    limiterCache = { key, limiters: createAskAiLimiters(config) };
  }
  return limiterCache.limiters;
};

export const POST = async (req: Request) => {
  const clientId = getClientId(req);
  const posthog = getPostHogClient();
  const config = resolveAskAiConfig();

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error("Ask AI: OPENROUTER_API_KEY is not set.");
    return askAiErrorResponse("unavailable", 503);
  }

  // Fair-use throttle, size caps and the daily cap come first, so abuse never
  // reaches the model call.
  const guard = await guardAskAiRequest(req, {
    clientId,
    limiters: getLimiters(config),
  });
  if (!guard.ok) {
    posthog.capture({
      distinctId: getPostHogDistinctIdFromRequest(req, clientId),
      event: "ai_chat_rejected",
      properties: {
        reason: guard.reason,
        retry_after_seconds: guard.retryAfterSeconds,
      },
    });
    after(async () => {
      await posthog.flush();
    });
    return guard.response;
  }

  // Build the provider per request so the API key is read at request time
  // rather than captured at module load (when env may not yet be populated).
  const openrouter = createOpenRouter({ apiKey });
  const { messages, traceId } = guard;
  const { modelId } = config;
  const distinctId = getPostHogDistinctIdFromRequest(req, clientId);

  posthog.capture({
    distinctId,
    event: "ai_chat_query_received",
    properties: {
      message_count: messages.length,
      model: modelId,
      trace_id: traceId,
    },
  });

  let modelMessages: Awaited<ReturnType<typeof convertToModelMessages>>;
  try {
    modelMessages = await convertToModelMessages(messages);
  } catch {
    return askAiErrorResponse("bad_request", 400);
  }

  const result = streamText({
    abortSignal: req.signal,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    // No automatic retries: a retry against a rate-limited upstream just burns
    // more of the daily quota. The user gets the friendly message instead.
    maxRetries: 0,
    messages: modelMessages,
    model: withTracing(openrouter.chat(modelId), posthog, {
      posthogCaptureImmediate: true,
      posthogDistinctId: distinctId,
      posthogModelOverride: modelId,
      posthogProperties: {
        $ai_span_name: "docs_ask_ai",
        message_count: messages.length,
      },
      posthogProviderOverride: "openrouter",
      posthogTraceId: traceId,
    }),
    stopWhen: stepCountIs(5),
    system: systemPrompt,
    tools: { search: createSearchTool({ distinctId, posthog, traceId }) },
  });

  after(async () => {
    await posthog.flush();
  });

  return result.toUIMessageStreamResponse({
    // Never stream a raw provider error to the browser. Rate-limit, quota and
    // credit errors become "busy"; everything else "unavailable".
    onError: (error) => {
      const code = classifyUpstreamError(error);
      console.error("Ask AI upstream error:", code, error);
      posthog.capture({
        distinctId,
        event: "ai_chat_upstream_error",
        properties: { code, model: modelId, trace_id: traceId },
      });
      return serializeAskAiError(code);
    },
  });
};
