import { describe, expect, it } from "vitest";
import { modelFromModelsDev } from "../field-mapper";
import { resolveModel } from "../resolver";
import { model, modelsDev } from "./fixtures";

describe("resolveModel", () => {
  it("resolves only within the explicitly selected provider", () => {
    expect(resolveModel(modelsDev(), "source/source-model")?.data.name).toBe("Source Model");
    expect(resolveModel(modelsDev(), "other/source-model")).toBeNull();
  });

  it("supports case-insensitive ids within the selected provider", () => {
    expect(resolveModel(modelsDev("Model-X"), "source/model-x")?.data.id).toBe("Model-X");
  });

  it("resolves Codex metadata without consulting models.dev", () => {
    const resolved = resolveModel({}, "codex/gpt-5.6-sol");
    expect(resolved?.data).toMatchObject({
      id: "gpt-5.6-sol",
      limit: { context: 272000, output: 128000 },
    });
    expect(resolved?.piMetadata?.thinkingLevelMap.max).toBe("max");
  });

  it("rejects malformed source paths", () => {
    expect(resolveModel(modelsDev(), "source-only")).toBeNull();
  });

  it("fails closed on ambiguous case-insensitive matches", () => {
    const data = {
      source: {
        id: "source",
        name: "Source",
        models: { "Model-X": model({ id: "Model-X" }), "model-x": model({ id: "model-x" }) },
      },
    };
    expect(resolveModel(data, "source/MODEL-X")).toBeNull();
  });
});

describe("modelFromModelsDev", () => {
  it("maps supported fields and ignores unsupported input modalities", () => {
    expect(
      modelFromModelsDev("pi-id", model({ modalities: { input: ["text", "audio", "image"] } })),
    ).toEqual({
      id: "pi-id",
      name: "Source Model",
      contextWindow: 128000,
      maxTokens: 8192,
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    });
  });
});
