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
    ]);
  });

  it("resolves Codex sources and OpenAI-prefixed aliases", () => {
    expect(resolveCodexModel("openai/gpt-5.6-sol")).toBe(CODEX_GPT_MODELS["gpt-5.6-sol"]);
    expect(codexSourceModel("codex/gpt-5.6-sol")).toMatchObject({
      contextWindow: 272000,
      compactThreshold: 244800,
      defaultReasoningLevel: "low",
      thinkingLevelMap: { max: "max" },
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
});
