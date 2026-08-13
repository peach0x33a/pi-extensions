import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelCost } from "@earendil-works/pi-ai";
import { loadConfig } from "./config.js";
import { clearFastStatus, isFastEnabled, toggleFast, updateFastStatus } from "./fast-mode.js";
import { compactionLifecycle } from "./lifecycle.js";
import { effectiveBranchMessages, manualCompaction } from "./manual-compaction.js";
import { isEligibleGptModelId, resolveCodexModel } from "./metadata.js";
import { streamGptEnhancedResponses } from "./stream.js";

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

export default async function gptEnhance(pi: ExtensionAPI): Promise<void> {
  const config = loadConfig();
  if (!config.enabled) return;

  await registerResponsesProviders(pi);

  pi.on("session_start", (_event, ctx) => {
    compactionLifecycle.restoreContext(ctx.model, effectiveBranchMessages(ctx));
    updateFastStatus(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    compactionLifecycle.restoreContext(event.model, effectiveBranchMessages(ctx));
    updateFastStatus(ctx, event.model);
  });

  pi.on("message_end", async (event, ctx) => {
    const outcome = await compactionLifecycle.finishMessage(event.message, ctx.model);
    if (outcome.kind === "server-compacted" && config.notify && ctx.hasUI) {
      ctx.ui.notify(
        `OpenAI server compaction completed for ${outcome.provider}/${outcome.modelId}.`,
        "warning",
      );
    }
  });

  pi.on("session_before_switch", () => compactionLifecycle.clearContext());
  pi.on("session_before_fork", () => compactionLifecycle.clearContext());
  pi.on("session_before_tree", () => compactionLifecycle.clearContext());
  pi.on("session_shutdown", (_event, ctx) => {
    clearFastStatus(ctx);
    compactionLifecycle.reset();
  });

  pi.on("session_before_compact", (event, ctx) => {
    const outcome = compactionLifecycle.beforeLocalCompaction(
      ctx.model,
      config.notify && ctx.hasUI,
    );
    if (outcome.kind === "pass-through") return undefined;
    if (outcome.kind === "write-server-marker") {
      return {
        compaction: {
          summary:
            "OpenAI server compaction completed; this marker resets Pi's local context estimate.",
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          details: { source: "openai-server" },
        },
      };
    }
    if (outcome.notifyActive) {
      ctx.ui.notify(
        `OpenAI server compaction is active for ${outcome.provider}/${outcome.modelId}; Pi compaction was skipped.`,
        "info",
      );
    }
    return { cancel: true };
  });

  pi.registerCommand("gpt-enhance", {
    description:
      "Show GPT enhancement status, toggle Fast mode, refresh capabilities, or compact the server response chain",
    handler: async (args, ctx) => {
      const subcommand = args.trim() || "status";
      const model = ctx.model;
      if (!compactionLifecycle.isEligible(model)) {
        updateFastStatus(ctx, model);
        ctx.ui.notify("Current model is not an eligible OpenAI Responses GPT model.", "info");
        return;
      }
      if (subcommand === "status") {
        const capability = compactionLifecycle.capability(model);
        const fastState = isFastEnabled(model) ? "fast mode on (priority)" : "fast mode off";
        ctx.ui.notify(
          `gpt-enhance: metadata enabled; server compaction ${capability}; ${fastState}.`,
          capability === "unsupported" ? "warning" : "info",
        );
        updateFastStatus(ctx, model);
        return;
      }
      if (subcommand === "fast") {
        const enabled = toggleFast(model);
        updateFastStatus(ctx, model);
        ctx.ui.notify(
          `gpt-enhance: fast mode ${enabled ? "enabled" : "disabled"} for ${model.provider}/${model.id}.`,
          "info",
        );
        return;
      }
      if (subcommand === "update") {
        await compactionLifecycle.refreshCapabilities(model);
        ctx.ui.notify(
          `gpt-enhance: capability cache cleared for ${model.provider}/${model.id}; the next request will probe it again.`,
          "info",
        );
        return;
      }
      if (subcommand !== "compact") {
        ctx.ui.notify("Usage: /gpt-enhance [status|fast|compact|update]", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Server compaction requires an idle session.", "warning");
        return;
      }

      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) {
        ctx.ui.notify(`Server compaction failed: ${auth.error}`, "error");
        return;
      }
      try {
        const result = await manualCompaction.compact(model, auth, ctx);
        ctx.ui.notify(`Server compaction completed: ${result.responseId}.`, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`${message} Pi local compaction was not run.`, "error");
      }
    },
  });
}
