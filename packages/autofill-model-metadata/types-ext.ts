/** Minimal Pi provider types used by this extension. */
export type ModelInput = "text" | "image";

export interface ModelCost {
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

export interface ProviderModelConfig {
  id: string;
  name: string;
  api?: unknown;
  baseUrl?: string;
  reasoning: boolean;
  thinkingLevelMap?: unknown;
  input: ModelInput[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  compat?: unknown;
}

export interface ProviderConfig {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: unknown;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models: ProviderModelConfig[];
}

export interface ExtensionAPI {
  registerProvider(name: string, config: ProviderConfig): void;
  unregisterProvider(name: string): void;
}
