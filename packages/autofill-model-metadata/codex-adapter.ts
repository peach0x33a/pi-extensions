import { CODEX_GPT_MODELS, type CodexModelMetadata } from "pi-codex-gpt-metadata";
import { LOG_PREFIX } from "./util";
import type { ResolvedSource } from "./types";

/** Resolve and clone one model from the canonical Codex catalog. */
export function resolveCodexSource(
  source: string,
  requestedModelId: string,
  catalog: Readonly<Record<string, CodexModelMetadata>> = CODEX_GPT_MODELS,
): ResolvedSource | null {
  let model = catalog[requestedModelId];
  if (!model) {
    const requestedLower = requestedModelId.toLowerCase();
    const matches = Object.entries(catalog).filter(
      ([key, candidate]) =>
        key.toLowerCase() === requestedLower || candidate.id.toLowerCase() === requestedLower,
    );
    if (matches.length > 1) {
      console.warn(
        `${LOG_PREFIX} Ambiguous source model "${source}": case-insensitive match hits ${matches.map(([key]) => key).join(", ")}`,
      );
      return null;
    }
    model = matches[0]?.[1];
  }

  if (!model) {
    // Preserve the previous failure wording for unknown codex/* sources.
    console.warn(`${LOG_PREFIX} Source provider "codex" not found for ${source}`);
    return null;
  }

  return {
    metadata: {
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      input: [...model.input],
      cost: cloneCost(model.cost),
      thinkingLevelMap: { ...model.thinkingLevelMap },
      compat: { ...model.compat },
    },
    provenance: {
      source,
      catalog: "codex",
      providerId: "codex",
      requestedModelId,
      resolvedModelId: model.id,
    },
  };
}

function cloneCost(modelCost: CodexModelMetadata["cost"]): ResolvedSource["metadata"]["cost"] {
  return {
    input: modelCost.input,
    output: modelCost.output,
    cacheRead: modelCost.cacheRead,
    cacheWrite: modelCost.cacheWrite,
    ...(modelCost.tiers ? { tiers: modelCost.tiers.map((tier) => ({ ...tier })) } : {}),
  };
}
