import { describe, expect, it } from "vitest";
import { mapResolvedModel } from "../field-mapper";
import type { PiModelEntry, ResolvedSource } from "../types";

function resolvedSource(): ResolvedSource {
  return {
    metadata: {
      name: "Source Name",
      contextWindow: 128000,
      maxTokens: 8192,
      reasoning: true,
      input: ["text", "image"],
      cost: {
        input: 1,
        output: 2,
        cacheRead: 0.1,
        cacheWrite: 0.2,
        tiers: [{ input: 10, output: 20, cacheRead: 1, cacheWrite: 2, inputTokensAbove: 100000 }],
      },
      thinkingLevelMap: { off: null, low: "low", high: "high" },
      compat: { supportsStrictMode: true, nested: { enabled: true } },
    },
    provenance: {
      source: "codex/source-model",
      catalog: "codex",
      providerId: "codex",
      requestedModelId: "source-model",
      resolvedModelId: "source-model",
    },
  };
}

describe("mapResolvedModel", () => {
  it("constructs the complete model and preserves provenance", () => {
    const result = mapResolvedModel("local-id", resolvedSource(), undefined);
    expect(result.model).toMatchObject({
      id: "local-id",
      name: "Source Name",
      contextWindow: 128000,
      maxTokens: 8192,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
      thinkingLevelMap: { low: "low", high: "high" },
      compat: { supportsStrictMode: true },
    });
    expect(result.provenance.source).toBe("codex/source-model");
    expect(result.filledFields).toEqual([
      "name",
      "contextWindow",
      "maxTokens",
      "reasoning",
      "input",
      "cost",
      "thinkingLevelMap",
      "compat",
    ]);
    expect(result.overriddenFields).toEqual([]);
  });

  it("applies every scalar/model override with undefined-only checks", () => {
    const explicit: PiModelEntry = {
      id: "local-id",
      name: "",
      contextWindow: 0,
      maxTokens: 0,
      reasoning: false,
      input: [],
      api: "",
      baseUrl: "",
      headers: {},
      compat: false,
      thinkingLevelMap: {},
    };
    const result = mapResolvedModel("local-id", resolvedSource(), explicit);
    expect(result.model).toMatchObject({
      name: "",
      contextWindow: 0,
      maxTokens: 0,
      reasoning: false,
      input: [],
      api: "",
      baseUrl: "",
      headers: {},
      compat: false,
      thinkingLevelMap: {},
    });
    expect(result.overriddenFields).toEqual([
      "name",
      "contextWindow",
      "maxTokens",
      "reasoning",
      "input",
      "api",
      "baseUrl",
      "headers",
      "compat",
      "thinkingLevelMap",
    ]);
  });

  it("merges partial cost per property, preserves zero, and retains source tiers", () => {
    const result = mapResolvedModel("local-id", resolvedSource(), {
      id: "local-id",
      cost: { input: 0, cacheWrite: 0 },
    });
    expect(result.model.cost).toEqual({
      input: 0,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0,
      tiers: [{ input: 10, output: 20, cacheRead: 1, cacheWrite: 2, inputTokensAbove: 100000 }],
    });
    expect(result.filledFields).not.toContain("cost");
    expect(result.overriddenFields).toContain("cost");
  });

  it("lets explicit cost tiers, compat, and thinking maps replace source values", () => {
    const explicitTier = {
      input: 30,
      output: 40,
      cacheRead: 3,
      cacheWrite: 4,
      inputTokensAbove: 200000,
    };
    const result = mapResolvedModel("local-id", resolvedSource(), {
      id: "local-id",
      cost: { tiers: [explicitTier] },
      compat: { supportsStrictMode: false },
      thinkingLevelMap: { off: "none", low: null },
    });
    expect(result.model.cost.tiers).toEqual([explicitTier]);
    expect(result.model.compat).toEqual({ supportsStrictMode: false });
    expect(result.model.thinkingLevelMap).toEqual({ off: "none", low: null });
  });

  it("does not mutate or retain mutable references to source or explicit inputs", () => {
    const source = resolvedSource();
    const explicit: PiModelEntry = {
      id: "local-id",
      input: ["text"],
      cost: { input: 0 },
      headers: { authorization: "secret" },
      compat: { nested: { explicit: true } },
      thinkingLevelMap: { high: "max" },
    };
    const sourceBefore = structuredClone(source);
    const explicitBefore = structuredClone(explicit);
    const result = mapResolvedModel("local-id", source, explicit);

    result.model.input.push("image");
    result.model.cost.tiers![0].input = 999;
    result.model.headers!.authorization = "changed";
    (result.model.compat as { nested: { explicit: boolean } }).nested.explicit = false;
    result.model.thinkingLevelMap!.high = null;

    expect(source).toEqual(sourceBefore);
    expect(explicit).toEqual(explicitBefore);
  });
});
