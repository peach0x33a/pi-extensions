export interface CodexModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<{
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    inputTokensAbove: number;
  }>;
}

export interface CodexModelMetadata {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: true;
  input: Array<"text" | "image">;
  cost: CodexModelCost;
  thinkingLevelMap: Record<string, string | null>;
  compat: Record<string, boolean>;
  /** Codex service (speed) tiers the model supports, e.g. priority, ultrafast. */
  serviceTiers?: Array<"priority" | "ultrafast">;
  defaultReasoningLevel: string;
  compactThreshold: number;
}

const CONTEXT_WINDOW = 272_000;
const ONE_MILLION_CONTEXT_WINDOW = 1_000_000;
const MAX_TOKENS = 128_000;

const BASE_THINKING_LEVELS = {
  off: null,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: null,
} as const;

const MAX_THINKING_LEVELS = { ...BASE_THINKING_LEVELS, max: "max" } as const;
const BASE_COMPAT = {
  supportsStrictMode: true,
  supportsOpenAIGrammarTools: true,
  supportsToolSearch: true,
} as const;
const CACHE_COMPAT = { ...BASE_COMPAT, supportsExplicitPromptCacheMode: true } as const;
const PRIORITY_TIERS = ["priority"] as const;
const PRIORITY_ULTRAFAST_TIERS = ["priority", "ultrafast"] as const;

function cost(
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  tier?: { input: number; output: number; cacheRead: number; cacheWrite: number },
): CodexModelCost {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(tier ? { tiers: [{ inputTokensAbove: CONTEXT_WINDOW, ...tier }] } : {}),
  };
}

function model(
  id: string,
  name: string,
  defaultReasoningLevel: string,
  modelCost: CodexModelCost,
  serviceTiers?: ReadonlyArray<"priority" | "ultrafast">,
  supportsMax = false,
  contextWindow = CONTEXT_WINDOW,
): CodexModelMetadata {
  return {
    id,
    name,
    contextWindow,
    maxTokens: MAX_TOKENS,
    reasoning: true,
    input: ["text", "image"],
    cost: modelCost,
    thinkingLevelMap: supportsMax ? { ...MAX_THINKING_LEVELS } : { ...BASE_THINKING_LEVELS },
    compat: supportsMax ? { ...CACHE_COMPAT } : { ...BASE_COMPAT },
    ...(serviceTiers ? { serviceTiers: [...serviceTiers] } : {}),
    defaultReasoningLevel,
    compactThreshold: Math.floor(contextWindow * 0.9),
  };
}

/**
 * Metadata mirrored from Codex's bundled models-manager catalog. Codex reports
 * an effective 272k input window and derives auto-compaction at 90% when the
 * per-model threshold is null. Pi-specific output limits and public OpenAI
 * prices complete the fields required by registerProvider(). Pi 0.83 exposes
 * reasoning levels only through max, so Codex's ultra level cannot be
 * represented in thinkingLevelMap.
 */
export const CODEX_GPT_MODELS: Readonly<Record<string, CodexModelMetadata>> = {
  "gpt-5.2": model("gpt-5.2", "GPT-5.2", "medium", cost(1.75, 14, 0.175, 0)),
  "gpt-5.4": model(
    "gpt-5.4",
    "GPT-5.4",
    "medium",
    cost(2.5, 15, 0.25, 0, { input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 }),
    PRIORITY_TIERS,
  ),
  "gpt-5.4-mini": model("gpt-5.4-mini", "GPT-5.4 Mini", "medium", cost(0.75, 4.5, 0.075, 0)),
  "gpt-5.5": model(
    "gpt-5.5",
    "GPT-5.5",
    "medium",
    cost(5, 30, 0.5, 0, { input: 10, output: 45, cacheRead: 1, cacheWrite: 0 }),
    PRIORITY_TIERS,
  ),
  "gpt-5.6-luna": model(
    "gpt-5.6-luna",
    "GPT-5.6 Luna",
    "medium",
    cost(1, 6, 0.1, 1.25, { input: 2, output: 9, cacheRead: 0.2, cacheWrite: 2.5 }),
    PRIORITY_TIERS,
    true,
  ),
  "gpt-5.6-sol": model(
    "gpt-5.6-sol",
    "GPT-5.6 Sol",
    "low",
    cost(5, 30, 0.5, 6.25, { input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }),
    PRIORITY_ULTRAFAST_TIERS,
    true,
  ),
  "gpt-5.6-sol[1m]": model(
    "gpt-5.6-sol[1m]",
    "GPT-5.6 Sol (1M)",
    "low",
    cost(5, 30, 0.5, 6.25, { input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }),
    PRIORITY_ULTRAFAST_TIERS,
    true,
    ONE_MILLION_CONTEXT_WINDOW,
  ),
  "gpt-5.6-terra": model(
    "gpt-5.6-terra",
    "GPT-5.6 Terra",
    "medium",
    cost(2.5, 15, 0.25, 3.125, { input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 6.25 }),
    PRIORITY_TIERS,
    true,
  ),
  "gpt-6-astra": model(
    "gpt-6-astra",
    "GPT-6 Astra",
    "low",
    cost(10, 50, 1, 12.5, { input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }),
    PRIORITY_TIERS,
    true,
  ),
};

export function normalizedGptModelId(modelId: unknown): string | undefined {
  if (typeof modelId !== "string") return undefined;
  if (modelId.startsWith("gpt-")) return modelId;
  return modelId.startsWith("openai/gpt-") ? modelId.slice("openai/".length) : undefined;
}

export function isEligibleGptModelId(modelId: unknown): boolean {
  return normalizedGptModelId(modelId) !== undefined;
}

export function resolveCodexModel(modelId: unknown): CodexModelMetadata | undefined {
  const normalized = normalizedGptModelId(modelId);
  return normalized ? CODEX_GPT_MODELS[normalized] : undefined;
}

export function codexSourceModel(source: string): CodexModelMetadata | undefined {
  if (!source.startsWith("codex/")) return undefined;
  return resolveCodexModel(source.slice("codex/".length));
}
