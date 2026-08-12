import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsDevThinkingLevelMap, resolveModelsDevSource } from "../models-dev-adapter";
import { model, modelsDev } from "./fixtures";

const ALL_NULL = {
  off: null,
  minimal: null,
  low: null,
  medium: null,
  high: null,
  xhigh: null,
  max: null,
};

const warnings: ReturnType<typeof vi.spyOn>[] = [];
afterEach(() => {
  for (const warning of warnings.splice(0)) warning.mockRestore();
});

function silenceWarnings() {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  warnings.push(warning);
  return warning;
}

describe("resolveModelsDevSource", () => {
  it("resolves an exact selected key and records source provenance", () => {
    const resolved = resolveModelsDevSource(
      modelsDev(),
      "source/source-model",
      "source",
      "source-model",
    );
    expect(resolved).toMatchObject({
      metadata: { name: "Source Model", contextWindow: 128000, maxTokens: 8192 },
      provenance: {
        source: "source/source-model",
        catalog: "models.dev",
        providerId: "source",
        requestedModelId: "source-model",
        resolvedModelId: "source-model",
      },
    });
  });

  it("resolves case-insensitive model keys and candidate ids", () => {
    expect(
      resolveModelsDevSource(modelsDev("Model-X"), "source/model-x", "source", "model-x")
        ?.provenance.resolvedModelId,
    ).toBe("Model-X");

    const byId = modelsDev("catalog-key", { id: "Actual-ID" });
    expect(
      resolveModelsDevSource(byId, "source/actual-id", "source", "actual-id")?.provenance
        .resolvedModelId,
    ).toBe("Actual-ID");
  });

  it("rejects ambiguous case-insensitive key/id matches", () => {
    silenceWarnings();
    const data = {
      source: {
        id: "source",
        models: {
          "Model-X": model({ id: "first" }),
          other: model({ id: "model-x" }),
        },
      },
    };
    expect(resolveModelsDevSource(data, "source/MODEL-X", "source", "MODEL-X")).toBeNull();
  });

  it("rejects missing providers and models with the existing warnings", () => {
    const warning = silenceWarnings();
    expect(resolveModelsDevSource(modelsDev(), "other/model", "other", "model")).toBeNull();
    expect(resolveModelsDevSource(modelsDev(), "source/missing", "source", "missing")).toBeNull();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Source provider "other"'));
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Source model "missing"'));
  });

  it("validates only the explicitly selected model and rejects an invalid selection", () => {
    const warning = silenceWarnings();
    const data = modelsDev("bad", { name: "" });
    expect(resolveModelsDevSource(data, "source/bad", "source", "bad")).toBeNull();
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('Invalid source model "source/bad"'),
    );
  });

  it("filters unsupported modalities and normalizes snake_case cost once", () => {
    const resolved = resolveModelsDevSource(
      modelsDev("model", { modalities: { input: ["audio", "text", "image"] } }),
      "source/model",
      "source",
      "model",
    );
    expect(resolved?.metadata.input).toEqual(["text", "image"]);
    expect(resolved?.metadata.cost).toEqual({
      input: 1,
      output: 2,
      cacheRead: 0.1,
      cacheWrite: 0.2,
    });
  });
});

describe("modelsDevThinkingLevelMap", () => {
  it("maps none and same-named effort levels", () => {
    expect(
      modelsDevThinkingLevelMap([
        { type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
      ]),
    ).toEqual({
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "max",
    });
  });

  it("ignores default, null, and the string null", () => {
    expect(
      modelsDevThinkingLevelMap([
        { type: "effort", values: ["default", null, "null", "medium"], default: "high" },
      ]),
    ).toEqual({ ...ALL_NULL, medium: "medium" });
  });

  it("uses the all-null fallback for absent, toggle, budget, and all-null effort controls", () => {
    expect(modelsDevThinkingLevelMap()).toEqual(ALL_NULL);
    expect(modelsDevThinkingLevelMap([{ type: "toggle", values: ["on", "off"] }])).toEqual(
      ALL_NULL,
    );
    expect(modelsDevThinkingLevelMap([{ type: "budget_tokens", min: 1, max: 10 }])).toEqual(
      ALL_NULL,
    );
    expect(
      modelsDevThinkingLevelMap([{ type: "effort", values: [null, "default", "null"] }]),
    ).toEqual(ALL_NULL);
  });
});
