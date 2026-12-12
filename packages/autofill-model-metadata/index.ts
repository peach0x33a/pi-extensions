import { loadConfig, loadPiModelsConfig } from "./config";
import { SourceResolver } from "./resolver";
import { mapResolvedModel } from "./field-mapper";
import { ConfigDumper, type ResolutionMap } from "./debug";
import { errorMessage, LOG_PREFIX } from "./util";
import type {
  DebugConfig,
  ModelResolutionResult,
  PiModelEntry,
  PiModelsConfig,
  PiProviderEntry,
  ResolvedSource,
} from "./types";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "./types-ext";

/** Register strictly mapped providers using metadata from models.dev. */
export default async function autoModelConfig(pi: ExtensionAPI): Promise<void> {
  const [config, piModels] = await Promise.all([loadConfig(), loadPiModelsConfig()]);
  if (!config) return;
  if (!piModels) {
    console.error(
      `${LOG_PREFIX} auto-models.jsonc is configured but models.json could not be loaded; registration skipped`,
    );
    return;
  }

  const mappingErrors = validateMappingCoverage(config.mapping, piModels);
  if (mappingErrors.length > 0) {
    for (const error of mappingErrors) console.error(`${LOG_PREFIX} ${error}`);
    console.error(
      `${LOG_PREFIX} Registration aborted: explicit mappings must exactly cover each mapped provider`,
    );
    return;
  }

  const resolver = new SourceResolver(config);
  const registrations: Array<{ name: string; config: ProviderConfig }> = [];
  const resolutions: ResolutionMap = new Map();
  let failed = false;
  const strict = config.strict !== false;

  for (const [providerName, providerMappings] of Object.entries(config.mapping)) {
    const providerEntry = piModels.providers[providerName];
    const existingModels = modelEntriesById(providerEntry);
    const models: ProviderModelConfig[] = [];
    const providerResolutions = new Map<string, ModelResolutionResult>();
    resolutions.set(providerName, providerResolutions);

    for (const [modelId, source] of Object.entries(providerMappings)) {
      let resolved;
      try {
        resolved = await resolver.resolve(source);
      } catch (error) {
        console.error(`${LOG_PREFIX} Failed to load models.dev data: ${errorMessage(error)}`);
        return;
      }
      if (!resolved) {
        failed = true;
        providerResolutions.set(modelId, { source, filledFields: [], warning: "source not found" });
        if (!strict) {
          console.error(
            `${LOG_PREFIX} ${providerName}/${modelId}: source "${source}" could not be resolved; registering from models.json fields only`,
          );
          models.push(
            mapResolvedModel(
              modelId,
              unresolvedFallback(modelId, source),
              existingModels.get(modelId),
            ).model,
          );
        }
        continue;
      }

      const mapped = mapResolvedModel(modelId, resolved, existingModels.get(modelId));
      models.push(mapped.model);
      providerResolutions.set(modelId, {
        source: mapped.provenance.source,
        filledFields: mapped.filledFields,
        overriddenFields: mapped.overriddenFields,
      });
    }

    registrations.push({ name: providerName, config: providerConfig(providerEntry, models) });
  }

  if (failed && strict) {
    console.error(
      `${LOG_PREFIX} Registration aborted: one or more explicit models.dev sources could not be resolved`,
    );
    await writeDebugDump(config.debug, piModels, registrations, resolutions, resolver);
    return;
  }

  for (const registration of registrations) {
    pi.registerProvider(registration.name, registration.config);
    autofillRegisteredProviders().add(registration.name);
  }

  await writeDebugDump(config.debug, piModels, registrations, resolutions, resolver);
}

export function validateMappingCoverage(
  mapping: Record<string, Record<string, string>>,
  piModels: PiModelsConfig,
): string[] {
  const errors: string[] = [];
  for (const [providerName, providerMappings] of Object.entries(mapping)) {
    const invalidReason = piModels.invalidProviders?.[providerName];
    if (invalidReason !== undefined) {
      errors.push(`Mapped provider "${providerName}" is invalid in models.json: ${invalidReason}`);
      continue;
    }
    const provider = piModels.providers[providerName];
    if (!provider) {
      errors.push(`Mapped provider "${providerName}" is absent from models.json`);
      continue;
    }
    const configuredIds = new Set(modelEntriesById(provider).keys());
    const mappedIds = new Set(Object.keys(providerMappings));
    for (const modelId of configuredIds) {
      if (!mappedIds.has(modelId))
        errors.push(`Missing explicit mapping for ${providerName}/${modelId}`);
    }
    for (const modelId of mappedIds) {
      if (!configuredIds.has(modelId))
        errors.push(`${providerName}/${modelId} is mapped but absent from models.json`);
    }
  }
  return errors;
}

/** Conservative defaults (matching Pi's own) for a model whose source could not be resolved. */
function unresolvedFallback(modelId: string, source: string): ResolvedSource {
  return {
    metadata: {
      name: modelId,
      contextWindow: 128000,
      maxTokens: 16384,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {},
    },
    provenance: {
      source,
      catalog: "models.dev",
      providerId: "",
      requestedModelId: modelId,
      resolvedModelId: modelId,
    },
  };
}

function providerConfig(provider: PiProviderEntry, models: ProviderModelConfig[]): ProviderConfig {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    api: provider.api,
    authHeader: provider.authHeader,
    headers: provider.headers,
    models,
  };
}

const AUTOFILL_REGISTERED_PROVIDERS = Symbol.for(
  "pi-extensions.autofill-model-metadata.registered-providers",
);

function autofillRegisteredProviders(): Set<string> {
  const globalState = globalThis as typeof globalThis & {
    [AUTOFILL_REGISTERED_PROVIDERS]?: Set<string>;
  };
  return (globalState[AUTOFILL_REGISTERED_PROVIDERS] ??= new Set<string>());
}

function modelEntriesById(provider: PiProviderEntry): Map<string, PiModelEntry | undefined> {
  return new Map(
    (provider.models ?? []).map((model) => [
      typeof model === "string" ? model : model.id,
      typeof model === "string" ? undefined : model,
    ]),
  );
}

async function writeDebugDump(
  debug: DebugConfig | undefined,
  piModels: PiModelsConfig,
  registrations: Array<{ name: string; config: ProviderConfig }>,
  resolutions: ResolutionMap,
  resolver: SourceResolver,
): Promise<void> {
  if (!debug) return;
  const before = diagnosticSnapshot(piModels);
  const after = structuredClone(before);
  const afterProviders = after.providers as Record<string, unknown>;
  for (const { name, config } of registrations) afterProviders[name] = redactProvider(config);
  try {
    await new ConfigDumper(debug).dump(
      before,
      after,
      resolutions,
      await resolver.getModelsDevCacheAge(),
    );
  } catch (error) {
    console.warn(`${LOG_PREFIX} Could not write debug dump: ${errorMessage(error)}`);
  }
}

function diagnosticSnapshot(config: PiModelsConfig): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  for (const [name, provider] of Object.entries(config.providers))
    providers[name] = redactProvider(provider);
  return { providers };
}

function redactProvider(provider: PiProviderEntry | ProviderConfig): Record<string, unknown> {
  const { apiKey, headers, models, ...safe } = provider;
  return {
    ...safe,
    ...(apiKey ? { apiKey: "<redacted>" } : {}),
    ...(headers ? { headers: "<redacted>" } : {}),
    models: (models ?? []).map((model) => {
      if (typeof model === "string") return model;
      const { headers: modelHeaders, ...safeModel } = model;
      return modelHeaders ? { ...safeModel, headers: "<redacted>" } : safeModel;
    }),
  };
}
