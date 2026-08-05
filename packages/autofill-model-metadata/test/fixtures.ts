import type { ModelsDevData, ModelsDevModel } from "../types";

export function model(overrides: Partial<ModelsDevModel> = {}): ModelsDevModel {
  return {
    id: "source-model",
    name: "Source Model",
    reasoning: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: 128000, output: 8192 },
    cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
    ...overrides,
  };
}

export function modelsDev(
  modelId = "source-model",
  overrides: Partial<ModelsDevModel> = {},
): ModelsDevData {
  return {
    source: {
      id: "source",
      name: "Source",
      models: { [modelId]: model({ id: modelId, ...overrides }) },
    },
  };
}
