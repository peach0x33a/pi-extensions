import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModelCost } from "@earendil-works/pi-ai";
import { loadConfig } from "./config.js";
import {
  clearStatusBar,
  isFastEnabled,
  toggleFast,
  updateCompressionStatus,
  updateFastStatus,
} from "./fast-mode.js";
import { registerApplyPatchSupport } from "./apply-patch-tool.js";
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

type CommandTone = "accent" | "dim" | "error" | "success" | "text" | "warning";
type CommandTheme = {
  fg?: (color: CommandTone, text: string) => string;
  bold?: (text: string) => string;
};
type CommandUi = {
  theme?: CommandTheme;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
};
type CommandRow = {
  label: string;
  value: string;
  tone?: CommandTone;
};

const GPT_ENHANCE_SUBCOMMANDS = [
  { value: "status", label: "status", description: "Show enhancement status" },
  { value: "fast", label: "fast", description: "Toggle Fast mode" },
  { value: "update", label: "update", description: "Clear the compaction capability cache" },
  { value: "compact", label: "compact", description: "Compact the server response chain" },
];

function commandCompletions(prefix: string) {
  const candidate = prefix.trimStart().toLowerCase();
  if (/\s/.test(candidate)) return null;
  const matches = GPT_ENHANCE_SUBCOMMANDS.filter(({ value }) => value.startsWith(candidate));
  return matches.length > 0 ? matches : null;
}

function themed(theme: CommandTheme | undefined, tone: CommandTone, text: string): string {
  return typeof theme?.fg === "function" ? theme.fg(tone, text) : text;
}

function formatCommandPanel(
  theme: CommandTheme | undefined,
  title: string,
  rows: readonly CommandRow[],
): string {
  const heading = typeof theme?.bold === "function" ? theme.bold(title) : title;
  const labelWidth = Math.max(0, ...rows.map(({ label }) => label.length)) + 2;
  return [
    themed(theme, "accent", heading),
    ...rows.flatMap(({ label, value, tone = "text" }) =>
      value
        .split(/\r?\n/)
        .map((line, index) =>
          index === 0
            ? `  ${themed(theme, "dim", label.padEnd(labelWidth))}${themed(theme, tone, line)}`
            : `${" ".repeat(labelWidth + 2)}${themed(theme, tone, line)}`,
        ),
    ),
  ].join("\n");
}

function notifyCommand(
  ui: CommandUi,
  title: string,
  rows: readonly CommandRow[],
  type: "info" | "warning" | "error" = "info",
): void {
  ui.notify(formatCommandPanel(ui.theme, title, rows), type);
}

function modelLabel(model: unknown): string {
  if (!isRecord(model)) return "none";
  const provider = typeof model.provider === "string" ? model.provider : "unknown";
  const id = typeof model.id === "string" ? model.id : "unknown";
  return `${provider}/${id}`;
}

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
  const applyPatchSupport = registerApplyPatchSupport(pi, { enabled: config.applyPatch });
  const refreshStatusBar = (
    ctx: Parameters<typeof updateFastStatus>[0],
    model = ctx?.model,
  ): void => {
    updateCompressionStatus(ctx, compactionLifecycle.capability(model), {
      statusBar: config.statusBar,
      compression: config.compression,
      eligible: compactionLifecycle.isEligible(model),
    });
    updateFastStatus(ctx, model, config.statusBar);
  };

  pi.on("session_start", (_event, ctx) => {
    compactionLifecycle.restoreContext(ctx.model, effectiveBranchMessages(ctx));
    refreshStatusBar(ctx);
  });

  pi.on("model_select", (event, ctx) => {
    compactionLifecycle.restoreContext(event.model, effectiveBranchMessages(ctx));
    refreshStatusBar(ctx, event.model);
  });

  pi.on("message_end", async (event, ctx) => {
    const outcome = await compactionLifecycle.finishMessage(event.message, ctx.model);
    refreshStatusBar(ctx);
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
    clearStatusBar(ctx);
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
    getArgumentCompletions: commandCompletions,
    handler: async (args, ctx) => {
      const subcommand = args.trim().toLowerCase() || "status";
      const model = ctx.model;
      const modelName = modelLabel(model);
      const eligible = compactionLifecycle.isEligible(model);

      if (subcommand === "status") {
        if (!eligible) {
          notifyCommand(
            ctx.ui,
            "gpt-enhance",
            [
              { label: "model", value: modelName },
              { label: "compatibility", value: "unavailable", tone: "warning" },
              { label: "requires", value: "openai-responses + gpt-*", tone: "dim" },
            ],
            "warning",
          );
          refreshStatusBar(ctx, model);
          return;
        }

        const capability = compactionLifecycle.capability(model);
        const fastEnabled = isFastEnabled(model);
        const applyPatchSupportState = applyPatchSupport.state();
        const applyPatchState =
          applyPatchSupportState === "active"
            ? ({ value: "active", tone: "success" } as const)
            : applyPatchSupportState === "external"
              ? ({ value: "external", tone: "dim" } as const)
              : applyPatchSupportState === "inactive"
                ? ({ value: "inactive", tone: "warning" } as const)
                : ({ value: "off", tone: "dim" } as const);
        const capabilityState = !config.compression
          ? ({ value: "disabled", tone: "dim" } as const)
          : capability === "supported"
            ? ({ value: "supported", tone: "success" } as const)
            : capability === "unsupported"
              ? ({ value: "unsupported", tone: "warning" } as const)
              : ({ value: "not probed", tone: "dim" } as const);

        notifyCommand(
          ctx.ui,
          "gpt-enhance",
          [
            { label: "model", value: modelName },
            { label: "metadata", value: "on", tone: "success" },
            { label: "server compact", ...capabilityState },
            {
              label: "fast mode",
              value: fastEnabled ? "on (priority)" : "off",
              tone: fastEnabled ? "success" : "dim",
            },
            {
              label: "instructions",
              value: config.promoteSystemPromptToInstructions ? "on" : "off",
              tone: config.promoteSystemPromptToInstructions ? "success" : "dim",
            },
            { label: "apply_patch", ...applyPatchState },
            {
              label: "status bar",
              value: config.statusBar ? "on" : "off",
              tone: config.statusBar ? "success" : "dim",
            },
          ],
          capability === "unsupported" ? "warning" : "info",
        );
        refreshStatusBar(ctx, model);
        return;
      }

      if (!eligible) {
        refreshStatusBar(ctx, model);
        notifyCommand(
          ctx.ui,
          `gpt-enhance / ${subcommand}`,
          [
            { label: "model", value: modelName },
            { label: "state", value: "unavailable", tone: "warning" },
            { label: "requires", value: "openai-responses + gpt-*", tone: "dim" },
          ],
          "warning",
        );
        return;
      }

      if (subcommand === "fast") {
        try {
          const enabled = await toggleFast(model);
          refreshStatusBar(ctx, model);
          notifyCommand(ctx.ui, "gpt-enhance / fast", [
            { label: "model", value: modelName },
            {
              label: "state",
              value: enabled ? "on (priority)" : "off",
              tone: enabled ? "success" : "dim",
            },
          ]);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notifyCommand(
            ctx.ui,
            "gpt-enhance / fast",
            [
              { label: "state", value: "failed", tone: "error" },
              { label: "reason", value: message },
            ],
            "error",
          );
        }
        return;
      }

      if (subcommand === "update") {
        await compactionLifecycle.refreshCapabilities(model);
        refreshStatusBar(ctx, model);
        notifyCommand(ctx.ui, "gpt-enhance / update", [
          { label: "model", value: modelName },
          { label: "cache", value: "cleared", tone: "success" },
          { label: "next request", value: "will probe support", tone: "dim" },
        ]);
        return;
      }

      if (subcommand !== "compact") {
        notifyCommand(
          ctx.ui,
          "gpt-enhance / command",
          [
            { label: "unknown", value: subcommand, tone: "warning" },
            { label: "usage", value: "status | fast | update | compact", tone: "dim" },
          ],
          "warning",
        );
        return;
      }

      if (!ctx.isIdle()) {
        notifyCommand(
          ctx.ui,
          "gpt-enhance / compact",
          [
            { label: "state", value: "blocked", tone: "warning" },
            { label: "reason", value: "session is busy" },
          ],
          "warning",
        );
        return;
      }

      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) {
        notifyCommand(
          ctx.ui,
          "gpt-enhance / compact",
          [
            { label: "state", value: "failed", tone: "error" },
            { label: "reason", value: auth.error },
          ],
          "error",
        );
        return;
      }
      try {
        const result = await manualCompaction.compact(model, auth, ctx, {
          promoteSystemPromptToInstructions: config.promoteSystemPromptToInstructions,
        });
        notifyCommand(ctx.ui, "gpt-enhance / compact", [
          { label: "model", value: modelName },
          { label: "state", value: "completed", tone: "success" },
          { label: "response", value: result.responseId },
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notifyCommand(
          ctx.ui,
          "gpt-enhance / compact",
          [
            { label: "state", value: "failed", tone: "error" },
            { label: "reason", value: message },
            { label: "local fallback", value: "not run", tone: "dim" },
          ],
          "error",
        );
      }
    },
  });
}
