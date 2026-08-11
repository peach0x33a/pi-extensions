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
import type { PreviousResponseIdCapability } from "./capabilities.js";
import {
  cachedPreviousResponseIdCapability,
  cachedPreviousResponseIdCapabilitySync,
  cachedResponsesCapabilitySync,
  clearCachedCapabilities,
  recordPreviousResponseIdCapability,
  recordResponsesCapability,
} from "./capabilities.js";
import { isEligibleGptModelId } from "./metadata.js";

export type CompressionCapability = "unknown" | "supported" | "unsupported";

type RuntimeState = {
  capability: CompressionCapability;
  responseId?: string;
  previousResponseIdCapability?: PreviousResponseIdCapability;
  serverCompactionPending?: boolean;
  serverCompactionNotificationPending?: boolean;
  serverCompactionSignature?: string;
  compactionInspection?: Promise<void>;
};

export type ManualCompactionResult = {
  responseId: string;
  usage?: unknown;
};

type RequestAuth = {
  apiKey?: string;
  headers?: Record<string, string>;
};

type ManualCompactionOptions = {
  input?: unknown;
  fetch?: FetchFunction;
};

type ManualCompactionOptionsInput = ManualCompactionOptions | FetchFunction;

const runtimeByModel = new Map<string, RuntimeState>();
const CONTINUATION_RESET_STATUSES = new Set([400, 404, 409, 422]);
const TRANSIENT_ASSISTANT_ERROR_PATTERNS = [
  /\bterminated\b/i,
  /\boverloaded\b/i,
  /\b(?:temporarily|service) unavailable\b/i,
  /\bstream ended without finish_reason\b/i,
  /\bstream[_ ]read[_ ]error\b/i,
  /\b(?:502|503|504)\b/i,
  /\b(?:connection|network|fetch|request).*(?:reset|closed|lost|timeout)\b/i,
];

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

function isTransientAssistantError(message: Record<string, unknown>): boolean {
  const errorMessage = message.errorMessage;
  if (message.stopReason !== "error" || typeof errorMessage !== "string") return false;
  return TRANSIENT_ASSISTANT_ERROR_PATTERNS.some((pattern) => pattern.test(errorMessage));
}

export function recordAssistantResponse(message: unknown, model: unknown): void {
  if (!isEnhanceableModel(model) || !isRecord(message) || message.role !== "assistant") return;
  // Preserve the last completed chain across user interrupts and retryable stream failures.
  if (message.stopReason === "aborted" || isTransientAssistantError(message)) return;
  if (message.stopReason === "error") {
    const state = runtimeState(model);
    state.capability = "unknown";
    delete state.responseId;
    delete state.serverCompactionPending;
    delete state.serverCompactionNotificationPending;
    // Keep the identity so a retried response cannot re-notify the same item.
    delete state.compactionInspection;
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
      message.stopReason !== "error" &&
      message.stopReason !== "aborted" &&
      message.api === model.api &&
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
  for (const state of runtimeByModel.values()) {
    delete state.responseId;
    delete state.serverCompactionPending;
    delete state.serverCompactionNotificationPending;
    delete state.serverCompactionSignature;
    delete state.compactionInspection;
  }
}

function findServerCompactionItem(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findServerCompactionItem(item);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.type === "compaction" || value.type === "compaction_summary") return value;
  return (
    findServerCompactionItem(value.item) ??
    findServerCompactionItem(value.output) ??
    findServerCompactionItem(value.response)
  );
}

function serverCompactionSignature(value: unknown): string | undefined {
  const item = findServerCompactionItem(value);
  if (!item) return undefined;
  if (typeof item.id === "string" && item.id) return `${item.type}:${item.id}`;
  return `${item.type}:${JSON.stringify(item)}`;
}

function disableServerCompression(state: RuntimeState): void {
  state.capability = "unsupported";
  delete state.responseId;
  delete state.serverCompactionPending;
  delete state.serverCompactionNotificationPending;
  delete state.serverCompactionSignature;
  delete state.compactionInspection;
}

function markServerCompaction(state: RuntimeState, value: unknown): boolean {
  const signature = serverCompactionSignature(value);
  if (!signature || state.serverCompactionSignature === signature) return false;
  state.serverCompactionSignature = signature;
  state.serverCompactionPending = true;
  state.serverCompactionNotificationPending = true;
  return true;
}

function inspectServerCompaction(response: Response, state: RuntimeState): Promise<void> {
  return response
    .clone()
    .text()
    .then((text) => {
      if (!text) return;
      try {
        if (markServerCompaction(state, JSON.parse(text) as unknown)) return;
      } catch {
        // Streaming Responses bodies contain one JSON object per SSE data line.
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          if (markServerCompaction(state, JSON.parse(data) as unknown)) return;
        } catch {
          // Ignore non-JSON SSE data; Pi's parser will report protocol errors.
        }
      }
    })
    .catch(() => undefined);
}

export async function waitForServerCompaction(model: unknown): Promise<boolean> {
  if (!isEnhanceableModel(model)) return false;
  const state = runtimeState(model);
  await state.compactionInspection;
  const shouldNotify = state.serverCompactionNotificationPending === true;
  delete state.serverCompactionNotificationPending;
  return shouldNotify;
}

export function consumeServerCompaction(model: unknown): boolean {
  if (!isEnhanceableModel(model)) return false;
  const state = runtimeState(model);
  const pending = state.serverCompactionPending === true;
  delete state.serverCompactionPending;
  delete state.serverCompactionNotificationPending;
  return pending;
}

export function hasServerResponseChain(model: unknown): boolean {
  return isEnhanceableModel(model) && Boolean(runtimeState(model).responseId);
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function compactEndpoint(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/responses/compact`;
}

function errorMessage(response: Response, body: unknown): string {
  if (isRecord(body) && isRecord(body.error) && typeof body.error.message === "string") {
    return body.error.message;
  }
  return `HTTP ${response.status} ${response.statusText}`.trim();
}

function isPreviousResponseIdUnsupported(response: Response, body: unknown): boolean {
  const message = errorMessage(response, body).toLowerCase();
  return (
    message.includes("previous_response_id") &&
    (message.includes("not supported") ||
      message.includes("unsupported") ||
      message.includes("only supported"))
  );
}

/** Compact the current server-side response chain without invoking Pi local compaction. */
export async function compactResponseChain(
  model: Model<any>,
  auth: RequestAuth,
  options: ManualCompactionOptionsInput = {},
): Promise<ManualCompactionResult> {
  if (!isEnhanceableModel(model)) {
    throw new Error("Current model is not an eligible OpenAI Responses GPT model.");
  }
  const state = runtimeState(model);
  const compactOptions: ManualCompactionOptions =
    typeof options === "function" ? { fetch: options } : options;
  const previousResponseId = state.responseId;
  const cachedCapability = await cachedPreviousResponseIdCapability(model);
  state.previousResponseIdCapability = cachedCapability;
  const usePreviousResponseId = Boolean(previousResponseId) && cachedCapability !== "unsupported";
  if (!usePreviousResponseId && compactOptions.input === undefined) {
    throw new Error("No server response chain or conversation input is available yet.");
  }

  const headers = { ...(model.headers ?? {}), ...(auth.headers ?? {}) } as Record<string, string>;
  if (auth.apiKey && !hasHeader(headers, "authorization")) {
    headers.Authorization = `Bearer ${auth.apiKey}`;
  }
  headers["Content-Type"] ??= "application/json";

  const fetchImpl = compactOptions.fetch ?? globalThis.fetch;
  const request = async (payload: Record<string, unknown>) => {
    const response = await fetchImpl(compactEndpoint(model.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    const body: unknown = await response.json().catch(() => undefined);
    return { response, body };
  };

  let usedPreviousResponseId = usePreviousResponseId;
  let result = await request(
    usePreviousResponseId
      ? { model: model.id, previous_response_id: previousResponseId }
      : { model: model.id, input: compactOptions.input },
  );

  if (
    usedPreviousResponseId &&
    !result.response.ok &&
    compactOptions.input !== undefined &&
    isPreviousResponseIdUnsupported(result.response, result.body)
  ) {
    state.previousResponseIdCapability = "unsupported";
    await recordPreviousResponseIdCapability(model, "unsupported");
    usedPreviousResponseId = false;
    result = await request({ model: model.id, input: compactOptions.input });
  }

  if (!result.response.ok) {
    throw new Error(`Server compaction failed: ${errorMessage(result.response, result.body)}`);
  }
  if (!isRecord(result.body) || typeof result.body.id !== "string" || !result.body.id) {
    throw new Error("Server compaction returned no response id.");
  }

  if (usedPreviousResponseId) {
    state.previousResponseIdCapability = "supported";
    await recordPreviousResponseIdCapability(model, "supported");
  }
  await recordResponsesCapability(model, "supported");
  state.capability = "supported";
  state.responseId = result.body.id;
  return {
    responseId: result.body.id,
    ...("usage" in result.body ? { usage: result.body.usage } : {}),
  };
}

export async function refreshCachedCapabilities(model: unknown): Promise<boolean> {
  if (!isEnhanceableModel(model)) return false;
  await clearCachedCapabilities(model);
  const state = runtimeState(model);
  state.capability = "unknown";
  delete state.responseId;
  delete state.previousResponseIdCapability;
  delete state.serverCompactionPending;
  delete state.serverCompactionNotificationPending;
  delete state.serverCompactionSignature;
  delete state.compactionInspection;
  return true;
}

export function resetRuntimeState(): void {
  runtimeByModel.clear();
}

function setPreviousResponseIdCapability(
  model: Model<any>,
  state: RuntimeState,
  capability: Exclude<PreviousResponseIdCapability, "unknown">,
): void {
  state.previousResponseIdCapability = capability;
  void recordPreviousResponseIdCapability(model, capability);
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
    state.previousResponseIdCapability !== "unsupported" &&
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
        disableServerCompression(params.state);
        void recordResponsesCapability(params.model, "unsupported");
      }
      return fallback;
    }

    if (first.ok) {
      params.state.capability = "supported";
      void recordResponsesCapability(params.model, "supported");
      if (enhancedBody.previous_response_id !== undefined) {
        setPreviousResponseIdCapability(params.model, params.state, "supported");
      }
      params.state.compactionInspection = inspectServerCompaction(first, params.state);
      return first;
    }
    if (!original) return first;

    const previousResponseIdUnsupported =
      enhancedBody.previous_response_id !== undefined &&
      isPreviousResponseIdUnsupported(
        first,
        await first
          .clone()
          .json()
          .catch(() => undefined),
      );
    if (previousResponseIdUnsupported) {
      setPreviousResponseIdCapability(params.model, params.state, "unsupported");
    }

    if (
      enhancedBody.previous_response_id !== undefined &&
      CONTINUATION_RESET_STATUSES.has(first.status)
    ) {
      if (previousResponseIdUnsupported) {
        // A stateless full-history request would compact the same transcript every turn.
        disableServerCompression(params.state);
        return fetchImpl(input, { ...init, body: JSON.stringify(original) });
      }

      const withoutContinuation = compressionPayload(original, params.model, {
        capability: "unknown",
        previousResponseIdCapability: "unknown",
      });
      const continued = await fetchImpl(input, {
        ...init,
        body: JSON.stringify(withoutContinuation),
      });
      if (continued.ok) {
        params.state.capability = "supported";
        void recordResponsesCapability(params.model, "supported");
        delete params.state.responseId;
        params.state.compactionInspection = inspectServerCompaction(continued, params.state);
        return continued;
      }
    }

    const fallback = await fetchImpl(input, { ...init, body: JSON.stringify(original) });
    if (fallback.ok) {
      disableServerCompression(params.state);
      void recordResponsesCapability(params.model, "unsupported");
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
  if (state.previousResponseIdCapability === undefined) {
    state.previousResponseIdCapability = cachedPreviousResponseIdCapabilitySync(typedModel);
  }
  if (state.previousResponseIdCapability === "unsupported") {
    disableServerCompression(state);
    return streamSimpleByApi(model, context, typedOptions);
  }
  if (
    state.capability === "unknown" &&
    cachedResponsesCapabilitySync(typedModel) === "unsupported"
  ) {
    state.capability = "unsupported";
  }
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
