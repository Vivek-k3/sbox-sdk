import { describe, expect, it } from "vitest";

import {
  ASK_AI_ERROR_CODES,
  ASK_AI_ERROR_MESSAGES,
  askAiErrorResponse,
  classifyUpstreamError,
  parseAskAiError,
  serializeAskAiError,
} from "./ask-ai-errors";

describe("classifyUpstreamError", () => {
  it("maps a 429 status to busy", () => {
    expect(classifyUpstreamError({ statusCode: 429 })).toBe("busy");
  });

  it("maps a 402 (out of credits) to busy", () => {
    expect(classifyUpstreamError({ statusCode: 402 })).toBe("busy");
  });

  it("maps OpenRouter's free-tier daily limit message to busy", () => {
    const error = new Error(
      "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day"
    );
    expect(classifyUpstreamError(error)).toBe("busy");
  });

  it("reads a 429 wrapped inside the provider's error body", () => {
    expect(
      classifyUpstreamError({
        data: { error: { code: 429, message: "Provider returned error" } },
        statusCode: 502,
      })
    ).toBe("busy");
  });

  it("reads quota text from the response body", () => {
    expect(
      classifyUpstreamError({
        message: "Bad Gateway",
        responseBody: '{"error":{"message":"Insufficient credits"}}',
        statusCode: 502,
      })
    ).toBe("busy");
  });

  it("finds a rate limit inside a retry wrapper", () => {
    expect(
      classifyUpstreamError({
        errors: [{ statusCode: 500 }, { statusCode: 429 }],
        lastError: { statusCode: 429 },
        message: "Failed after 3 attempts",
      })
    ).toBe("busy");
  });

  it("finds a rate limit in the error cause", () => {
    expect(
      classifyUpstreamError({
        cause: { message: "Too Many Requests" },
        message: "fetch failed",
      })
    ).toBe("busy");
  });

  it("maps other failures to unavailable", () => {
    expect(classifyUpstreamError({ statusCode: 500 })).toBe("unavailable");
    expect(classifyUpstreamError(new Error("socket hang up"))).toBe(
      "unavailable"
    );
    expect(classifyUpstreamError(null)).toBe("unavailable");
    expect(classifyUpstreamError("boom")).toBe("unavailable");
  });

  it("does not loop on a circular cause chain", () => {
    const error: { cause?: unknown; message: string } = { message: "x" };
    error.cause = error;
    expect(classifyUpstreamError(error)).toBe("unavailable");
  });
});

describe("wire format", () => {
  it("round-trips every code to its fixed message", () => {
    for (const code of ASK_AI_ERROR_CODES) {
      expect(parseAskAiError(serializeAskAiError(code))).toEqual({
        code,
        message: ASK_AI_ERROR_MESSAGES[code],
      });
    }
  });

  it("has the busy message the launch plan asks for", () => {
    expect(ASK_AI_ERROR_MESSAGES.busy).toBe(
      "Ask AI is busy right now. Search the docs or try again later."
    );
  });

  it("never shows a raw error", () => {
    for (const raw of [
      "Rate limit exceeded: free-models-per-day",
      "<html>502 Bad Gateway</html>",
      "Failed to fetch",
      '{"code":"not-a-real-code","message":"leak"}',
      "null",
      "",
      undefined,
    ]) {
      expect(parseAskAiError(raw)).toEqual({
        code: "unavailable",
        message: ASK_AI_ERROR_MESSAGES.unavailable,
      });
    }
  });

  it("builds JSON error responses", async () => {
    const response = askAiErrorResponse("rate_limited", 429, {
      "Retry-After": "5",
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(parseAskAiError(await response.text()).code).toBe("rate_limited");
  });
});
