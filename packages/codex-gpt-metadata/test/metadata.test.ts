import { describe, expect, it } from "vitest";
import {
  CODEX_GPT_MODELS,
  codexSourceModel,
  isEligibleGptModelId,
  resolveCodexModel,
} from "../metadata.js";

describe("Codex GPT metadata", () => {
  it("contains the mirrored GPT models and the 1M Sol variant", () => {
    expect(Object.keys(CODEX_GPT_MODELS).sort()).toEqual([
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.5",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-sol[1m]",
      "gpt-5.6-terra",
      "gpt-6-astra",
    ]);
  });

  it("resolves Codex sources and OpenAI-prefixed aliases", () => {
    expect(resolveCodexModel("openai/gpt-5.6-sol")).toBe(CODEX_GPT_MODELS["gpt-5.6-sol"]);
    expect(codexSourceModel("codex/gpt-5.6-sol")).toMatchObject({
      contextWindow: 272000,
      compactThreshold: 244800,
      defaultReasoningLevel: "low",
      thinkingLevelMap: { max: "max" },
      serviceTiers: ["priority", "ultrafast"],
    });
    expect(isEligibleGptModelId("anthropic/claude")).toBe(false);
  });

  it("resolves the 1M Sol variant with its expanded context metadata", () => {
    expect(resolveCodexModel("gpt-5.6-sol[1m]")).toMatchObject({
      id: "gpt-5.6-sol[1m]",
      contextWindow: 1_000_000,
      compactThreshold: 900_000,
      maxTokens: 128_000,
    });
    expect(codexSourceModel("codex/gpt-5.6-sol[1m]")?.contextWindow).toBe(1_000_000);
  });

  it("resolves GPT-6 Astra with its pricing and service tier metadata", () => {
    expect(resolveCodexModel("gpt-6-astra")).toMatchObject({
      id: "gpt-6-astra",
      name: "GPT-6 Astra",
      contextWindow: 272000,
      compactThreshold: 244800,
      defaultReasoningLevel: "low",
      thinkingLevelMap: { max: "max" },
      cost: {
        input: 10,
        output: 50,
        cacheRead: 1,
        cacheWrite: 12.5,
        tiers: [{ inputTokensAbove: 272000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
      },
      serviceTiers: ["priority"],
    });
    expect(resolveCodexModel("openai/gpt-6-astra")).toBe(CODEX_GPT_MODELS["gpt-6-astra"]);
  });

  it("omits service tiers for models without Codex tier data", () => {
    expect(resolveCodexModel("gpt-5.2")?.serviceTiers).toBeUndefined();
    expect(resolveCodexModel("gpt-5.4-mini")?.serviceTiers).toBeUndefined();
  });
});
