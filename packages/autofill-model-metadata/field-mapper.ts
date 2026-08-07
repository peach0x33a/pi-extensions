import type { ModelsDevModel, ModelsDevReasoningOption } from "./types";
import type { ProviderModelConfig, ThinkingLevelMap } from "./types-ext";

/** Pi thinking levels that can be driven by a provider's effort values. */
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Build a Pi thinkingLevelMap from models.dev `reasoning_options`.
 *
 * Only the `effort` option contributes levels: each supported value maps to the
 * same-named Pi level, unsupported levels map to null (Pi hides them, leaving
 * only [off]), and `none` maps to Pi's `off` level. "default"/null values are
 * skipped. Models with no effort option (toggle-only or none at all) still get
 * an all-null map so Pi never falls back to its fabricated default level list.
 */
export function getEffortThinkingLevelMap(
  reasoningOptions?: ModelsDevReasoningOption[],
): ThinkingLevelMap {
  const effort = reasoningOptions?.find((option) => option.name === "effort");
  const values = new Set(
    (effort?.values ?? []).filter(
      (value): value is string =>
        typeof value === "string" && value !== "default" && value !== "null",
    ),
  );
  const map: ThinkingLevelMap = { off: values.has("none") ? "none" : null };
  for (const level of EFFORT_LEVELS) map[level] = values.has(level) ? level : null;
  return map;
}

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
    thinkingLevelMap: getEffortThinkingLevelMap(data.reasoning_options),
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
  "thinkingLevelMap",
] as const;
