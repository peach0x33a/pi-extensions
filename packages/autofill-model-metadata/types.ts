import type { ModelCost, ModelInput, ProviderModelConfig, ThinkingLevelMap } from "./types-ext";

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
  /** Reasoning controls accepted by the provider, e.g. effort levels or an on/off toggle. */
  reasoning_options?: ModelsDevReasoningOption[];
  [field: string]: unknown;
}

/** A models.dev reasoning option: "toggle" (on/off), "effort" (values → Pi thinking levels), or "budget_tokens" (min/max). */
export interface ModelsDevReasoningOption {
  type: string;
  values?: Array<string | null>;
  default?: string | null;
  min?: number;
  max?: number;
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
  /** Proxy URL for models.dev downloads, e.g. http://user:pass@host:port. */
  proxy?: string;
  mapping: Record<string, Record<string, string>>;
  /**
   * Default true: any unresolvable source aborts registration for the whole run.
   * When false, such models are registered from their models.json fields alone
   * (conservative defaults for the rest) and the failure is reported as an error.
   */
  strict?: boolean;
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

export interface NormalizedSourceMetadata {
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ModelInput[];
  cost: ModelCost;
  thinkingLevelMap: ThinkingLevelMap;
  compat?: unknown;
}

export interface SourceProvenance {
  /** Exact configured source string. */
  source: string;
  catalog: "models.dev" | "codex";
  providerId: string;
  requestedModelId: string;
  resolvedModelId: string;
}

export interface ResolvedSource {
  metadata: NormalizedSourceMetadata;
  provenance: SourceProvenance;
}

export interface MappedModelResult {
  model: ProviderModelConfig;
  provenance: SourceProvenance;
  filledFields: string[];
  overriddenFields: string[];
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
