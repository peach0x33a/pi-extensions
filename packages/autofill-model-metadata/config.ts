import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { parse as parseJsonc } from "comment-json";
import { errorMessage, isNonNegativeNumber, isPositiveNumber, isRecord, LOG_PREFIX } from "./util";
import type {
  AutoModelConfig,
  DebugConfig,
  PiModelEntry,
  PiModelsConfig,
  PiProviderEntry,
} from "./types";
import type { ModelCost, ModelInput } from "./types-ext";

const DEFAULT_AGENT_DIR = path.join(os.homedir(), ".pi", "agent");
const MAPPING_FILENAME = "auto-models.jsonc";
const MODELS_FILENAME = "models.json";
const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks:", "socks5:"]);

export interface ConfigPaths {
  agentDir?: string;
  mappingPath?: string;
  modelsPath?: string;
}

/** Load and fully validate explicit Pi-provider/model → models.dev mappings. */
export async function loadConfig(paths: ConfigPaths = {}): Promise<AutoModelConfig | null> {
  const configPath =
    paths.mappingPath ?? path.join(paths.agentDir ?? DEFAULT_AGENT_DIR, MAPPING_FILENAME);
  const parsed = await readObjectFile(configPath, true);
  if (!parsed) return null;

  try {
    return parseAutoModelConfig(parsed);
  } catch (error) {
    console.error(`${LOG_PREFIX} Invalid config in ${configPath}: ${errorMessage(error)}`);
    return null;
  }
}

/** Read and validate Pi's provider/model declarations. */
export async function loadPiModelsConfig(paths: ConfigPaths = {}): Promise<PiModelsConfig | null> {
  const modelsPath =
    paths.modelsPath ?? path.join(paths.agentDir ?? DEFAULT_AGENT_DIR, MODELS_FILENAME);
  const parsed = await readObjectFile(modelsPath, false);
  if (!parsed) return null;

  try {
    return parsePiModelsConfig(parsed);
  } catch (error) {
    console.error(`${LOG_PREFIX} Invalid config in ${modelsPath}: ${errorMessage(error)}`);
    return null;
  }
}

function parseAutoModelConfig(cfg: Record<string, unknown>): AutoModelConfig {
  const rawMapping = cfg.mapping;
  assertRecord(rawMapping, '"mapping" must be a non-empty object');
  if (Object.keys(rawMapping).length === 0) throw new Error('"mapping" must be a non-empty object');

  const mapping: AutoModelConfig["mapping"] = {};
  for (const [providerName, rawProviderMapping] of Object.entries(rawMapping)) {
    if (!providerName.trim()) throw new Error("mapping contains an empty provider name");
    assertRecord(rawProviderMapping, `mapping.${providerName} must be an object`);
    if (Object.keys(rawProviderMapping).length === 0) {
      throw new Error(`mapping.${providerName} must contain at least one model`);
    }

    const providerMapping: Record<string, string> = {};
    for (const [modelId, source] of Object.entries(rawProviderMapping)) {
      if (!modelId.trim()) throw new Error(`mapping.${providerName} contains an empty model id`);
      if (typeof source !== "string" || !isSourcePath(source)) {
        throw new Error(
          `mapping.${providerName}.${modelId} must be "models.dev-provider/models.dev-model"`,
        );
      }
      providerMapping[modelId] = source;
    }
    mapping[providerName] = providerMapping;
  }

  const cacheTTL = optionalNonNegativeNumber(cfg.cacheTTL, "cacheTTL");
  const cachePath = optionalString(cfg.cachePath, "cachePath");
  const proxy = optionalProxy(cfg.proxy);
  const strict = cfg.strict === undefined ? undefined : requiredBoolean(cfg.strict, "strict");
  return { mapping, cacheTTL, cachePath, proxy, strict, debug: parseDebugConfig(cfg.debug) };
}

function parsePiModelsConfig(root: Record<string, unknown>): PiModelsConfig {
  assertRecord(root.providers, 'missing "providers" object');
  const providers: Record<string, PiProviderEntry> = {};
  const invalidProviders: Record<string, string> = {};

  // Validate each provider independently: models.json also holds providers this
  // extension never touches, and a broken unmapped one must not disable the rest.
  for (const [providerName, rawProvider] of Object.entries(root.providers)) {
    try {
      providers[providerName] = parseProviderEntry(providerName, rawProvider);
    } catch (error) {
      invalidProviders[providerName] = errorMessage(error);
    }
  }

  return { providers, invalidProviders };
}

function parseProviderEntry(providerName: string, rawProvider: unknown): PiProviderEntry {
  assertRecord(rawProvider, `providers.${providerName} must be an object`);

  let parsedModels: Array<PiModelEntry | string> | undefined;
  if (rawProvider.models !== undefined) {
    if (!Array.isArray(rawProvider.models))
      throw new Error(`providers.${providerName}.models must be an array`);
    parsedModels = [];
    const seen = new Set<string>();
    for (const [index, model] of rawProvider.models.entries()) {
      const label = `providers.${providerName}.models[${index}]`;
      const parsed = typeof model === "string" ? model : parseModelEntry(model, label);
      const id = typeof parsed === "string" ? parsed : parsed.id;
      if (!id.trim()) throw new Error(`${label} has an empty id`);
      if (seen.has(id))
        throw new Error(`providers.${providerName} contains duplicate model id "${id}"`);
      seen.add(id);
      parsedModels.push(parsed);
    }
  }

  return {
    name: optionalString(rawProvider.name, `providers.${providerName}.name`),
    baseUrl: optionalString(rawProvider.baseUrl, `providers.${providerName}.baseUrl`),
    apiKey: optionalString(rawProvider.apiKey, `providers.${providerName}.apiKey`),
    api: optionalString(rawProvider.api, `providers.${providerName}.api`),
    authHeader: optionalBoolean(rawProvider.authHeader, `providers.${providerName}.authHeader`),
    headers: optionalStringRecord(rawProvider.headers, `providers.${providerName}.headers`),
    models: parsedModels,
  };
}

/** Validate user-overridable model fields so bad values never reach registerProvider. */
function parseModelEntry(value: unknown, label: string): PiModelEntry {
  assertRecord(value, `${label} must be a string or object`);
  if (typeof value.id !== "string") throw new Error(`${label}.id must be a string`);
  return {
    ...value,
    id: value.id,
    name: optionalString(value.name, `${label}.name`),
    contextWindow: optionalPositiveNumber(value.contextWindow, `${label}.contextWindow`),
    maxTokens: optionalPositiveNumber(value.maxTokens, `${label}.maxTokens`),
    reasoning: optionalBoolean(value.reasoning, `${label}.reasoning`),
    input: optionalModelInputs(value.input, `${label}.input`),
    cost: optionalModelCost(value.cost, `${label}.cost`),
    baseUrl: optionalString(value.baseUrl, `${label}.baseUrl`),
    headers: optionalStringRecord(value.headers, `${label}.headers`),
  };
}

async function readObjectFile(
  filePath: string,
  jsonc: boolean,
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf-8");
  } catch (error) {
    if (!isMissingFile(error)) {
      console.error(`${LOG_PREFIX} Cannot read ${filePath}: ${errorMessage(error)}`);
    }
    return null;
  }

  try {
    const value: unknown = jsonc ? parseJsonc(raw) : JSON.parse(raw);
    assertRecord(value, "root must be an object");
    return value;
  } catch (error) {
    console.error(`${LOG_PREFIX} Cannot parse ${filePath}: ${errorMessage(error)}`);
    return null;
  }
}

function parseDebugConfig(raw: unknown): DebugConfig | undefined {
  if (raw === undefined) return undefined;
  assertRecord(raw, "debug must be an object");
  if (raw.enabled !== true) return undefined;
  return {
    enabled: true,
    dumpPath: optionalString(raw.dumpPath, "debug.dumpPath"),
    diffOnly: raw.diffOnly === undefined ? true : requiredBoolean(raw.diffOnly, "debug.diffOnly"),
  };
}

function isSourcePath(value: string): boolean {
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

function optionalProxy(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error('"proxy" must be a string URL');

  const proxy = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(proxy);
  } catch {
    throw new Error('"proxy" must be a valid proxy URL');
  }

  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('"proxy" must use http://, https://, socks://, or socks5://');
  }
  if (!parsed.hostname) throw new Error('"proxy" must include a proxy host');
  return proxy;
}

function optionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  return requiredBoolean(value, label);
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function optionalNonNegativeNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!isNonNegativeNumber(value)) throw new Error(`${label} must be a finite non-negative number`);
  return value;
}

function optionalPositiveNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!isPositiveNumber(value)) throw new Error(`${label} must be a finite positive number`);
  return value;
}

function optionalModelInputs(value: unknown, label: string): ModelInput[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    !value.every((item): item is ModelInput => item === "text" || item === "image")
  ) {
    throw new Error(`${label} must be an array containing only "text" and/or "image"`);
  }
  return value;
}

function optionalModelCost(value: unknown, label: string): Partial<ModelCost> | undefined {
  if (value === undefined) return undefined;
  assertRecord(value, `${label} must be an object`);
  for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    if (value[field] !== undefined && !isNonNegativeNumber(value[field])) {
      throw new Error(`${label}.${field} must be a finite non-negative number`);
    }
  }
  return value as Partial<ModelCost>;
}

function optionalStringRecord(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  assertRecord(value, `${label} must be an object`);
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") throw new Error(`${label}.${key} must be a string`);
    result[key] = item;
  }
  return result;
}

function assertRecord(value: unknown, message: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error(message);
}

function isMissingFile(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}
