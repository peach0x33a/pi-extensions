import { validateModelsDevModel } from "./cache";
import { errorMessage, LOG_PREFIX } from "./util";
import type { ModelsDevData, ModelsDevReasoningOption, ResolvedSource } from "./types";
import type { ThinkingLevelMap } from "./types-ext";

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Interpret models.dev-specific reasoning controls without leaking their shape downstream. */
export function modelsDevThinkingLevelMap(
  reasoningOptions?: ModelsDevReasoningOption[],
): ThinkingLevelMap {
  const effort = reasoningOptions?.find((option) => option.type === "effort");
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

/** Resolve and normalize one explicitly selected models.dev model. */
export function resolveModelsDevSource(
  modelsDev: ModelsDevData,
  source: string,
  providerId: string,
  requestedModelId: string,
): ResolvedSource | null {
  const provider = modelsDev[providerId];
  if (!provider) {
    console.warn(`${LOG_PREFIX} Source provider "${providerId}" not found for ${source}`);
    return null;
  }

  let candidate = provider.models[requestedModelId];
  if (!candidate) {
    const requestedLower = requestedModelId.toLowerCase();
    const matches = Object.entries(provider.models).filter(
      ([key, value]) =>
        key.toLowerCase() === requestedLower ||
        candidateId(value)?.toLowerCase() === requestedLower,
    );
    if (matches.length > 1) {
      console.warn(
        `${LOG_PREFIX} Ambiguous source model "${source}": case-insensitive match hits ${matches.map(([key]) => key).join(", ")}`,
      );
      return null;
    }
    candidate = matches[0]?.[1];
  }

  if (!candidate) {
    console.warn(`${LOG_PREFIX} Source model "${requestedModelId}" not found in ${providerId}`);
    return null;
  }

  try {
    const model = validateModelsDevModel(`${providerId}/${requestedModelId}`, candidate);
    return {
      metadata: {
        name: model.name,
        contextWindow: model.limit.context,
        maxTokens: model.limit.output,
        reasoning: model.reasoning,
        input: model.modalities.input.filter(
          (modality): modality is "text" | "image" => modality === "text" || modality === "image",
        ),
        cost: {
          input: model.cost?.input ?? 0,
          output: model.cost?.output ?? 0,
          cacheRead: model.cost?.cache_read ?? 0,
          cacheWrite: model.cost?.cache_write ?? 0,
        },
        thinkingLevelMap: modelsDevThinkingLevelMap(model.reasoning_options),
      },
      provenance: {
        source,
        catalog: "models.dev",
        providerId,
        requestedModelId,
        resolvedModelId: model.id,
      },
    };
  } catch (error) {
    console.warn(`${LOG_PREFIX} Invalid source model "${source}": ${errorMessage(error)}`);
    return null;
  }
}

function candidateId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("id" in value)) {
    return undefined;
  }
  return typeof value.id === "string" ? value.id : undefined;
}
