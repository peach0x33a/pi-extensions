import type { ModelsDevModel } from "./types";
import type { ProviderModelConfig } from "./types-ext";

/** Build a complete Pi model configuration from a validated models.dev model. */
export function modelFromModelsDev(modelId: string, data: ModelsDevModel): ProviderModelConfig {
  const input = data.modalities.input.filter(
    (modality): modality is "text" | "image" => modality === "text" || modality === "image",
  );

  return {
    id: modelId,
    name: data.name,
    contextWindow: data.limit.context,
    maxTokens: data.limit.output,
    reasoning: data.reasoning,
    input,
    cost: {
      input: data.cost?.input ?? 0,
      output: data.cost?.output ?? 0,
      cacheRead: data.cost?.cache_read ?? 0,
      cacheWrite: data.cost?.cache_write ?? 0,
    },
  };
}

export const FILLABLE_FIELDS = [
  "name",
  "contextWindow",
  "maxTokens",
  "reasoning",
  "input",
  "cost",
] as const;
