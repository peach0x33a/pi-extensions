import type { ModelCost, ProviderModelConfig } from "./types-ext";

// models.dev API types
export interface ModelsDevData {
  [providerId: string]: ModelsDevProvider;
}

export interface ModelsDevProvider {
  id?: string;
  name?: string;
  /** Raw model entries are validated only when explicitly selected. */
  models: Record<string, unknown>;
}

export interface ModelsDevModel {
  id: string;
  name: string;
  reasoning: boolean;
  modalities: { input: string[]; output?: string[] };
  cost?: ModelsDevCost;
  limit: { context: number; input?: number; output: number };
  [field: string]: unknown;
}

export interface ModelsDevCost {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
}

/** Plugin-only configuration with explicit Pi → models.dev mappings. */
export interface AutoModelConfig {
  cacheTTL?: number;
  cachePath?: string;
  mapping: Record<string, Record<string, string>>;
  debug?: DebugConfig;
}

/** Pi's existing ~/.pi/agent/models.json shape (only fields this extension needs). */
export interface PiModelsConfig {
  providers: Record<string, PiProviderEntry>;
  /** Providers that failed validation (name → reason). Only fatal for mapped providers. */
  invalidProviders?: Record<string, string>;
}

export interface PiProviderEntry {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models?: Array<PiModelEntry | string>;
}

export interface PiModelEntry extends Partial<Omit<ProviderModelConfig, "id" | "cost">> {
  id: string;
  cost?: Partial<ModelCost>;
  [field: string]: unknown;
}

export interface ModelResolutionResult {
  source: string;
  filledFields: string[];
  overriddenFields?: string[];
  warning?: string;
}

export interface DebugConfig {
  enabled: boolean;
  dumpPath?: string;
  diffOnly?: boolean;
}
