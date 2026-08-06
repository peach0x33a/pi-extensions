import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelCost } from "@earendil-works/pi-ai";
import { loadConfig } from "./config.js";
import { isEligibleGptModelId, resolveCodexModel } from "./metadata.js";
import {
  clearContinuationState,
  compressionCapability,
  isCompressionActive,
  isEnhanceableModel,
  recordAssistantResponse,
  resetRuntimeState,
  restoreAssistantResponse,
  streamGptEnhancedResponses,
} from "./stream.js";

const AUTOFILL_REGISTERED_PROVIDERS = Symbol.for(
  "pi-extensions.autofill-model-metadata.registered-providers",
);

type JsonRecord = Record<string, unknown>;
type ConfiguredModel = string | JsonRecord;

type ConfiguredProvider = JsonRecord & {
  api?: unknown;
  models?: ConfiguredModel[];
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function autofillRegisteredProviders(): Set<string> {
  const globalState = globalThis as typeof globalThis & {
    [AUTOFILL_REGISTERED_PROVIDERS]?: Set<string>;
  };
  return globalState[AUTOFILL_REGISTERED_PROVIDERS] ?? new Set<string>();
}

async function loadModelsConfig(): Promise<Record<string, ConfiguredProvider>> {
  try {
    const raw = await readFile(join(homedir(), ".pi", "agent", "models.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.providers)) return {};
    return Object.fromEntries(
      Object.entries(parsed.providers).filter((entry): entry is [string, ConfiguredProvider] =>
        isRecord(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

function configuredModelId(model: ConfiguredModel): string | undefined {
  return typeof model === "string" ? model : typeof model.id === "string" ? model.id : undefined;
}

function completeExistingModel(model: ConfiguredModel): JsonRecord | undefined {
  if (!isRecord(model)) return undefined;
  if (
    typeof model.id !== "string" ||
    typeof model.name !== "string" ||
    typeof model.reasoning !== "boolean" ||
    !Array.isArray(model.input) ||
    !isRecord(model.cost) ||
    typeof model.contextWindow !== "number" ||
    typeof model.maxTokens !== "number"
  ) {
    return undefined;
  }
  return model;
}

export function enhanceConfiguredModel(modelEntry: ConfiguredModel): JsonRecord | undefined {
  const id = configuredModelId(modelEntry);
  if (!id || !isEligibleGptModelId(id)) return completeExistingModel(modelEntry);
  const metadata = resolveCodexModel(id);
  if (!metadata) return completeExistingModel(modelEntry);
  const {
    compactThreshold: _compactThreshold,
    defaultReasoningLevel: _defaultReasoningLevel,
    ...providerMetadata
  } = metadata;
  const user = isRecord(modelEntry) ? modelEntry : {};
  const userCost = isRecord(user.cost) ? user.cost : {};
  return {
    ...providerMetadata,
    id,
    ...user,
    cost: { ...metadata.cost, ...userCost } as ModelCost,
  };
}

function providerFields(provider: ConfiguredProvider | undefined): JsonRecord {
  if (!provider) return {};
  const { models: _models, ...fields } = provider;
  return fields;
}

async function registerResponsesProviders(pi: ExtensionAPI): Promise<void> {
  const registeredByAutofill = autofillRegisteredProviders();
  const configuredProviders = await loadModelsConfig();
  const configuredOpenAI = configuredProviders.openai;
  if (!configuredOpenAI || configuredOpenAI.api === "openai-responses") {
    pi.registerProvider("openai", {
      ...providerFields(configuredOpenAI),
      api: "openai-responses",
      streamSimple: streamGptEnhancedResponses,
    });
  }

  for (const [providerName, provider] of Object.entries(configuredProviders)) {
    if (
      providerName === "openai" ||
      provider.api !== "openai-responses" ||
      !provider.models?.some((model) => isEligibleGptModelId(configuredModelId(model)))
    ) {
      continue;
    }

    const enhancedModels = provider.models.map(enhanceConfiguredModel);
    const canRegisterMetadata =
      !registeredByAutofill.has(providerName) &&
      enhancedModels.every((model): model is JsonRecord => model !== undefined);
    pi.registerProvider(providerName, {
      ...providerFields(provider),
      api: "openai-responses",
      streamSimple: streamGptEnhancedResponses,
      ...(canRegisterMetadata
        ? {
            models: enhancedModels as never,
          }
        : {}),
    });
  }
}

function branchMessages(ctx: {
  sessionManager: { getBranch(): Array<{ type: string; message?: unknown }> };
}): unknown[] {
  return ctx.sessionManager
    .getBranch()
    .flatMap((entry) => (entry.type === "message" && entry.message ? [entry.message] : []));
}

export default async function gptEnhance(pi: ExtensionAPI): Promise<void> {
  const config = loadConfig();
  if (!config.enabled) return;

  await registerResponsesProviders(pi);

  pi.on("session_start", (_event, ctx) => {
    clearContinuationState();
    restoreAssistantResponse(ctx.model, branchMessages(ctx));
  });

  pi.on("model_select", (event, ctx) => {
    clearContinuationState();
    restoreAssistantResponse(event.model, branchMessages(ctx));
  });

  pi.on("message_end", (event, ctx) => {
    recordAssistantResponse(event.message, ctx.model);
  });

  pi.on("session_before_switch", () => clearContinuationState());
  pi.on("session_before_fork", () => clearContinuationState());
  pi.on("session_before_tree", () => clearContinuationState());
  pi.on("session_shutdown", () => resetRuntimeState());

  let notified = false;
  pi.on("session_before_compact", (event, ctx) => {
    if (!isEnhanceableModel(ctx.model) || !isCompressionActive(ctx.model)) return undefined;
    if (config.notify && ctx.hasUI && !notified) {
      notified = true;
      ctx.ui.notify(
        `OpenAI server compaction is active for ${ctx.model.provider}/${ctx.model.id}; Pi compaction was skipped.`,
        "info",
      );
    }
    return { cancel: true };
  });

  pi.registerCommand("gpt-enhance", {
    description: "Show GPT enhancement status for the current model",
    handler: async (_args, ctx) => {
      const model = ctx.model;
      if (!isEnhanceableModel(model)) {
        ctx.ui.notify("Current model is not an eligible OpenAI Responses GPT model.", "info");
        return;
      }
      const capability = compressionCapability(model);
      ctx.ui.notify(
        `gpt-enhance: metadata enabled; server compaction ${capability}.`,
        capability === "unsupported" ? "warning" : "info",
      );
    },
  });
}
