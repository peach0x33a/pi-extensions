import type {
  Context,
  FetchFunction,
  Model,
  SimpleStreamOptions,
  StreamFunction,
} from "@earendil-works/pi-ai";
import {
  streamSimple as streamSimpleByApi,
  streamSimpleOpenAIResponses,
} from "@earendil-works/pi-ai/compat";
import { loadConfig } from "./config.js";
import { isEligibleGptModelId } from "./metadata.js";

export type CompressionCapability = "unknown" | "supported" | "unsupported";

type RuntimeState = {
  capability: CompressionCapability;
  responseId?: string;
};

const runtimeByModel = new Map<string, RuntimeState>();
const CONTINUATION_RESET_STATUSES = new Set([400, 404, 409, 422]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function modelKey(model: Pick<Model<any>, "provider" | "api" | "id" | "baseUrl">): string {
  return `${model.provider}:${model.api}:${model.id}:${model.baseUrl}`;
}

function runtimeState(model: Model<any>): RuntimeState {
  const key = modelKey(model);
  const existing = runtimeByModel.get(key);
  if (existing) return existing;
  const created: RuntimeState = { capability: "unknown" };
  runtimeByModel.set(key, created);
  return created;
}

export function isEnhanceableModel(model: unknown): model is Model<"openai-responses"> {
  return isRecord(model) && model.api === "openai-responses" && isEligibleGptModelId(model.id);
}

export function compressionCapability(model: unknown): CompressionCapability {
  return isEnhanceableModel(model) ? runtimeState(model).capability : "unsupported";
}

export function isCompressionActive(model: unknown): boolean {
  return compressionCapability(model) === "supported";
}

export function recordAssistantResponse(message: unknown, model: unknown): void {
  if (!isEnhanceableModel(model) || !isRecord(message) || message.role !== "assistant") return;
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const state = runtimeState(model);
    state.capability = "unknown";
    delete state.responseId;
    return;
  }
  if (
    message.api !== model.api ||
    message.provider !== model.provider ||
    message.model !== model.id ||
    typeof message.responseId !== "string" ||
    !message.responseId
  ) {
    return;
  }
  runtimeState(model).responseId = message.responseId;
}

export function restoreAssistantResponse(model: unknown, messages: readonly unknown[]): void {
  if (!isEnhanceableModel(model)) return;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (
      isRecord(message) &&
      message.role === "assistant" &&
      message.provider === model.provider &&
      message.model === model.id &&
      typeof message.responseId === "string" &&
      message.responseId
    ) {
      runtimeState(model).responseId = message.responseId;
      return;
    }
  }
}

export function clearContinuationState(): void {
  for (const state of runtimeByModel.values()) delete state.responseId;
}

export function resetRuntimeState(): void {
  runtimeByModel.clear();
}

function isAssistantResponseItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.type === "message") return value.role === "assistant";
  return [
    "reasoning",
    "function_call",
    "custom_tool_call",
    "tool_search_call",
    "web_search_call",
    "image_generation_call",
    "local_shell_call",
  ].includes(String(value.type));
}

function incrementalResponseInput(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) return undefined;
  let lastAssistantIndex = -1;
  for (const [index, item] of input.entries()) {
    if (isAssistantResponseItem(item)) lastAssistantIndex = index;
  }
  if (lastAssistantIndex < 0 || lastAssistantIndex === input.length - 1) return undefined;
  return input.slice(lastAssistantIndex + 1);
}

function compactThreshold(model: Model<any>, ratio: number, explicit?: number): number {
  if (explicit !== undefined) return explicit;
  return Math.max(1_000, Math.floor(model.contextWindow * Math.min(ratio, 0.95)));
}

function compressionPayload(
  payload: Record<string, unknown>,
  model: Model<any>,
  state: RuntimeState,
): Record<string, unknown> {
  const config = loadConfig();
  const next: Record<string, unknown> = { ...payload, store: true };
  if (next.context_management === undefined) {
    next.context_management = [
      {
        type: "compaction",
        compact_threshold: compactThreshold(model, config.thresholdRatio, config.compactThreshold),
      },
    ];
  }
  if (
    state.capability === "supported" &&
    state.responseId &&
    next.previous_response_id === undefined
  ) {
    const incrementalInput = incrementalResponseInput(next.input);
    if (incrementalInput) {
      next.input = incrementalInput;
      next.previous_response_id = state.responseId;
    }
  }
  return next;
}

function requestBody(init: RequestInit | undefined): Record<string, unknown> | undefined {
  if (typeof init?.body !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(init.body);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function createFallbackFetch(params: {
  model: Model<any>;
  state: RuntimeState;
  originalFetch?: FetchFunction;
  originalPayload: () => Record<string, unknown> | undefined;
}): FetchFunction {
  const fetchImpl = params.originalFetch ?? globalThis.fetch;
  return async (input, init) => {
    const enhancedBody = requestBody(init);
    const usedCompression = Array.isArray(enhancedBody?.context_management);
    if (!usedCompression) return fetchImpl(input, init);

    const original = params.originalPayload();
    let first: Response;
    try {
      first = await fetchImpl(input, init);
    } catch (error) {
      if (init?.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
      }
      if (!original) throw error;
      const fallback = await fetchImpl(input, { ...init, body: JSON.stringify(original) });
      if (fallback.ok) {
        params.state.capability = "unsupported";
        delete params.state.responseId;
      }
      return fallback;
    }

    if (first.ok) {
      params.state.capability = "supported";
      return first;
    }
    if (!original) return first;

    if (
      enhancedBody.previous_response_id !== undefined &&
      CONTINUATION_RESET_STATUSES.has(first.status)
    ) {
      const withoutContinuation = compressionPayload(original, params.model, {
        capability: "unknown",
      });
      const continued = await fetchImpl(input, {
        ...init,
        body: JSON.stringify(withoutContinuation),
      });
      if (continued.ok) {
        params.state.capability = "supported";
        delete params.state.responseId;
        return continued;
      }
    }

    const fallback = await fetchImpl(input, { ...init, body: JSON.stringify(original) });
    if (fallback.ok) {
      params.state.capability = "unsupported";
      delete params.state.responseId;
    }
    return fallback;
  };
}

/** Pi's standard OpenAI Responses stream with capability probing and fallback. */
export const streamGptEnhancedResponses: StreamFunction = (model, context, options) => {
  const typedModel = model as Model<"openai-responses">;
  const typedOptions = options as SimpleStreamOptions | undefined;
  const config = loadConfig();
  if (!config.enabled || !config.compression || !isEnhanceableModel(typedModel)) {
    return streamSimpleByApi(model, context, typedOptions);
  }

  const state = runtimeState(typedModel);
  if (state.capability === "unsupported") {
    return streamSimpleByApi(model, context, typedOptions);
  }

  let originalPayload: Record<string, unknown> | undefined;
  const originalOnPayload = typedOptions?.onPayload;
  const enhancedOptions: SimpleStreamOptions = {
    ...typedOptions,
    onPayload: async (payload, requestModel) => {
      const processed = (await originalOnPayload?.(payload, requestModel)) ?? payload;
      if (!isRecord(processed)) return processed;
      originalPayload = processed;
      return compressionPayload(processed, typedModel, state);
    },
    fetch: createFallbackFetch({
      model: typedModel,
      state,
      ...(typedOptions?.fetch ? { originalFetch: typedOptions.fetch } : {}),
      originalPayload: () => originalPayload,
    }),
  };

  return streamSimpleOpenAIResponses(typedModel, context, enhancedOptions);
};
