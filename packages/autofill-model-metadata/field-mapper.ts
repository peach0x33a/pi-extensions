import type { MappedModelResult, PiModelEntry, ResolvedSource } from "./types";
import type { ModelCost, ProviderModelConfig } from "./types-ext";

/** Build a complete, detached Pi model with explicit models.json fields taking precedence. */
export function mapResolvedModel(
  modelId: string,
  resolved: ResolvedSource,
  explicit: PiModelEntry | undefined,
): MappedModelResult {
  const source = resolved.metadata;
  const model: ProviderModelConfig = {
    id: modelId,
    name: source.name,
    contextWindow: source.contextWindow,
    maxTokens: source.maxTokens,
    reasoning: source.reasoning,
    input: [...source.input],
    cost: cloneCost(source.cost),
    thinkingLevelMap: { ...source.thinkingLevelMap },
    ...(source.compat !== undefined ? { compat: cloneValue(source.compat) } : {}),
  };
  const filledFields = [
    "name",
    "contextWindow",
    "maxTokens",
    "reasoning",
    "input",
    "cost",
    "thinkingLevelMap",
    ...(source.compat !== undefined ? ["compat"] : []),
  ];
  const overriddenFields: string[] = [];

  if (explicit?.name !== undefined) {
    model.name = explicit.name;
    overriddenFields.push("name");
  }
  if (explicit?.contextWindow !== undefined) {
    model.contextWindow = explicit.contextWindow;
    overriddenFields.push("contextWindow");
  }
  if (explicit?.maxTokens !== undefined) {
    model.maxTokens = explicit.maxTokens;
    overriddenFields.push("maxTokens");
  }
  if (explicit?.reasoning !== undefined) {
    model.reasoning = explicit.reasoning;
    overriddenFields.push("reasoning");
  }
  if (explicit?.input !== undefined) {
    model.input = [...explicit.input];
    overriddenFields.push("input");
  }
  if (explicit?.api !== undefined) {
    model.api = explicit.api;
    overriddenFields.push("api");
  }
  if (explicit?.baseUrl !== undefined) {
    model.baseUrl = explicit.baseUrl;
    overriddenFields.push("baseUrl");
  }
  if (explicit?.headers !== undefined) {
    model.headers = { ...explicit.headers };
    overriddenFields.push("headers");
  }
  if (explicit?.compat !== undefined) {
    model.compat = cloneValue(explicit.compat);
    overriddenFields.push("compat");
  }
  if (explicit?.thinkingLevelMap !== undefined) {
    model.thinkingLevelMap = { ...explicit.thinkingLevelMap };
    overriddenFields.push("thinkingLevelMap");
  }
  if (explicit?.cost !== undefined) {
    model.cost = mergeCost(model.cost, explicit.cost);
    overriddenFields.push("cost");
  }

  const overridden = new Set(overriddenFields);
  return {
    model,
    provenance: { ...resolved.provenance },
    filledFields: filledFields.filter((field) => !overridden.has(field)),
    overriddenFields,
  };
}

function mergeCost(source: ModelCost, explicit: Partial<ModelCost>): ModelCost {
  return {
    input: explicit.input !== undefined ? explicit.input : source.input,
    output: explicit.output !== undefined ? explicit.output : source.output,
    cacheRead: explicit.cacheRead !== undefined ? explicit.cacheRead : source.cacheRead,
    cacheWrite: explicit.cacheWrite !== undefined ? explicit.cacheWrite : source.cacheWrite,
    ...(explicit.tiers !== undefined
      ? { tiers: explicit.tiers.map((tier) => ({ ...tier })) }
      : source.tiers
        ? { tiers: source.tiers.map((tier) => ({ ...tier })) }
        : {}),
  };
}

function cloneCost(source: ModelCost): ModelCost {
  return {
    input: source.input,
    output: source.output,
    cacheRead: source.cacheRead,
    cacheWrite: source.cacheWrite,
    ...(source.tiers ? { tiers: source.tiers.map((tier) => ({ ...tier })) } : {}),
  };
}

function cloneValue<T>(value: T): T {
  return structuredClone(value);
}
