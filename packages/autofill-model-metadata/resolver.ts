import { codexSourceModel } from "pi-codex-gpt-metadata";
import { validateModelsDevModel } from "./cache";
import { errorMessage, LOG_PREFIX } from "./util";
import type { ModelsDevData, ModelsDevModel } from "./types";

export interface Resolution {
  data: ModelsDevModel;
  /** Exact configured metadata source, e.g. openai/gpt-4o or codex/gpt-5.6-sol. */
  source: string;
  piMetadata?: {
    thinkingLevelMap: Record<string, string | null>;
    compat: Record<string, boolean>;
    cost: import("./types-ext").ModelCost;
  };
}

/**
 * Resolve only an explicit `models.dev-provider/models.dev-model` mapping.
 * No global fallback: metadata may differ between source providers.
 */
export function resolveModel(modelsDev: ModelsDevData, target: string): Resolution | null {
  const codexModel = codexSourceModel(target);
  if (codexModel) {
    return {
      source: target,
      data: {
        id: codexModel.id,
        name: codexModel.name,
        reasoning: codexModel.reasoning,
        modalities: { input: codexModel.input },
        cost: {
          input: codexModel.cost.input,
          output: codexModel.cost.output,
          cache_read: codexModel.cost.cacheRead,
          cache_write: codexModel.cost.cacheWrite,
        },
        limit: { context: codexModel.contextWindow, output: codexModel.maxTokens },
      },
      piMetadata: {
        thinkingLevelMap: codexModel.thinkingLevelMap,
        compat: codexModel.compat,
        cost: codexModel.cost,
      },
    };
  }

  const slashIndex = target.indexOf("/");
  if (slashIndex <= 0 || slashIndex === target.length - 1) {
    console.warn(
      `${LOG_PREFIX} Invalid mapping "${target}" — expected "models.dev-provider/models.dev-model"`,
    );
    return null;
  }

  const providerId = target.slice(0, slashIndex);
  const requestedModelId = target.slice(slashIndex + 1);
  const provider = modelsDev[providerId];
  if (!provider) {
    console.warn(`${LOG_PREFIX} Source provider "${providerId}" not found for ${target}`);
    return null;
  }

  let model = provider.models[requestedModelId];
  if (!model) {
    const lower = requestedModelId.toLowerCase();
    const matches = Object.entries(provider.models).filter(
      ([key, candidate]) =>
        key.toLowerCase() === lower || getCandidateId(candidate)?.toLowerCase() === lower,
    );
    if (matches.length > 1) {
      console.warn(
        `${LOG_PREFIX} Ambiguous source model "${target}": case-insensitive match hits ${matches.map(([key]) => key).join(", ")}`,
      );
      return null;
    }
    model = matches[0]?.[1];
  }

  if (!model) {
    console.warn(`${LOG_PREFIX} Source model "${requestedModelId}" not found in ${providerId}`);
    return null;
  }

  try {
    return {
      data: validateModelsDevModel(`${providerId}/${requestedModelId}`, model),
      source: target,
    };
  } catch (error) {
    console.warn(`${LOG_PREFIX} Invalid source model "${target}": ${errorMessage(error)}`);
    return null;
  }
}

function getCandidateId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("id" in value))
    return undefined;
  return typeof value.id === "string" ? value.id : undefined;
}
