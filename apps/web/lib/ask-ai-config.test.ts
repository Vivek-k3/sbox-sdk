import { describe, expect, it } from "vitest";

import {
  DEFAULT_MODEL,
  DEFAULT_PAID_DAILY_CAP,
  isFreeModel,
  parsePositiveInt,
  resolveAskAiConfig,
} from "./ask-ai-config";

describe("isFreeModel", () => {
  it("treats the router and :free variants as free", () => {
    expect(isFreeModel("openrouter/free")).toBe(true);
    expect(isFreeModel("openai/gpt-oss-120b:free")).toBe(true);
  });

  it("treats everything else as paid", () => {
    expect(isFreeModel("openai/gpt-4o-mini")).toBe(false);
    expect(isFreeModel("anthropic/claude-sonnet-5-5")).toBe(false);
    expect(isFreeModel("openrouter/auto")).toBe(false);
    expect(isFreeModel("meta-llama/llama-3.3-70b-instruct:nitro")).toBe(false);
  });
});

describe("resolveAskAiConfig", () => {
  it("defaults to the free router with launch-day limits and no global cap", () => {
    expect(resolveAskAiConfig({})).toEqual({
      dailyCap: null,
      free: true,
      modelId: DEFAULT_MODEL,
      perIpDaily: { max: 50 },
      perMinute: { max: 10, windowSeconds: 60 },
    });
  });

  it("never falls back to a paid model for an empty or blank OPENROUTER_MODEL", () => {
    expect(resolveAskAiConfig({ OPENROUTER_MODEL: "" }).modelId).toBe(
      DEFAULT_MODEL
    );
    expect(resolveAskAiConfig({ OPENROUTER_MODEL: "   " }).modelId).toBe(
      DEFAULT_MODEL
    );
  });

  it("gives a paid model the default hard cap when ASK_AI_DAILY_CAP is unset", () => {
    const config = resolveAskAiConfig({
      OPENROUTER_MODEL: "openai/gpt-4o-mini",
    });
    expect(config.free).toBe(false);
    expect(config.dailyCap).toBe(DEFAULT_PAID_DAILY_CAP);
  });

  it("uses ASK_AI_DAILY_CAP for a paid model", () => {
    expect(
      resolveAskAiConfig({
        ASK_AI_DAILY_CAP: "120",
        OPENROUTER_MODEL: "openai/gpt-4o-mini",
      }).dailyCap
    ).toBe(120);
  });

  it.each(["0", "-5", "abc", "1.5", "", "Infinity"])(
    "never reads ASK_AI_DAILY_CAP=%j as unlimited for a paid model",
    (value) => {
      expect(
        resolveAskAiConfig({
          ASK_AI_DAILY_CAP: value,
          OPENROUTER_MODEL: "openai/gpt-4o-mini",
        }).dailyCap
      ).toBe(DEFAULT_PAID_DAILY_CAP);
    }
  );

  it("applies an explicit cap to a free model too", () => {
    expect(resolveAskAiConfig({ ASK_AI_DAILY_CAP: "800" }).dailyCap).toBe(800);
  });

  it("reads the per-IP limits from env and ignores junk", () => {
    expect(
      resolveAskAiConfig({
        AI_RATELIMIT_DAILY_MAX: "20",
        AI_RATELIMIT_MAX: "5",
        AI_RATELIMIT_WINDOW_SECONDS: "30",
      })
    ).toMatchObject({
      perIpDaily: { max: 20 },
      perMinute: { max: 5, windowSeconds: 30 },
    });
    expect(
      resolveAskAiConfig({ AI_RATELIMIT_DAILY_MAX: "0", AI_RATELIMIT_MAX: "x" })
    ).toMatchObject({
      perIpDaily: { max: 50 },
      perMinute: { max: 10 },
    });
  });
});

describe("parsePositiveInt", () => {
  it("accepts only positive integers", () => {
    expect(parsePositiveInt("7", 1)).toBe(7);
    expect(parsePositiveInt(undefined, 1)).toBe(1);
    expect(parsePositiveInt("0", 1)).toBe(1);
    expect(parsePositiveInt("2.5", 1)).toBe(1);
  });
});
