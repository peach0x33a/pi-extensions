import { convertToLlm, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { FetchFunction, Model } from "@earendil-works/pi-ai";
import { compactionLifecycle } from "./lifecycle.js";

export type ManualCompactionResult = {
  responseId: string;
  usage?: unknown;
};

export type RequestAuth = {
  apiKey?: string;
  headers?: Record<string, string>;
};

export type ManualCompactionOptions = {
  input?: unknown;
  fetch?: FetchFunction;
};

export type ManualCompactionOptionsInput = ManualCompactionOptions | FetchFunction;

export type EffectiveBranchContext = {
  sessionManager: {
    buildContextEntries(): Array<Parameters<typeof sessionEntryToContextMessages>[0]>;
  };
};

export type ManualCompactionContext = EffectiveBranchContext & {
  getSystemPrompt(): string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function effectiveBranchMessages(ctx: EffectiveBranchContext): unknown[] {
  return convertToLlm(
    ctx.sessionManager.buildContextEntries().flatMap((entry) => {
      return sessionEntryToContextMessages(entry);
    }),
  );
}

function sanitizeSurrogates(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/g, "\uFFFD");
}

export function buildManualCompactionInput(
  model: Model<any>,
  ctx: ManualCompactionContext,
): unknown {
  const messages = effectiveBranchMessages(ctx);
  if (messages.length === 0) {
    throw new Error("No conversation messages are available for server compaction.");
  }

  const input: Array<Record<string, unknown>> = [];
  const systemPrompt = ctx.getSystemPrompt();
  if (systemPrompt) {
    const supportsDeveloperRole =
      !isRecord(model.compat) || model.compat.supportsDeveloperRole !== false;
    input.push({
      role: model.reasoning && supportsDeveloperRole ? "developer" : "system",
      content: sanitizeSurrogates(systemPrompt),
    });
  }

  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === "user") {
      if (typeof message.content === "string") {
        input.push({
          role: "user",
          content: [{ type: "input_text", text: sanitizeSurrogates(message.content) }],
        });
      } else if (Array.isArray(message.content)) {
        const content: Array<Record<string, unknown>> = [];
        for (const item of message.content) {
          if (!isRecord(item)) continue;
          if (item.type === "text" && typeof item.text === "string") {
            content.push({ type: "input_text", text: sanitizeSurrogates(item.text) });
          } else if (item.type === "image" && typeof item.data === "string") {
            content.push({
              type: "input_image",
              detail: "auto",
              image_url: `data:${typeof item.mimeType === "string" ? item.mimeType : "image/png"};base64,${item.data}`,
            });
          }
        }
        if (content.length > 0) input.push({ role: "user", content });
      }
      continue;
    }

    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "thinking" && typeof block.thinkingSignature === "string") {
          try {
            input.push(JSON.parse(block.thinkingSignature) as Record<string, unknown>);
          } catch {
            // Ignore malformed provider signatures when rebuilding standalone input.
          }
        } else if (block.type === "text" && typeof block.text === "string") {
          input.push({
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: sanitizeSurrogates(block.text), annotations: [] },
            ],
            status: "completed",
          });
        } else if (block.type === "toolCall") {
          const id = typeof block.id === "string" ? block.id.split("|") : [];
          if (typeof block.name !== "string") continue;
          input.push({
            type: "function_call",
            call_id: id[0] ?? "pi_tool_call",
            ...(id[1] ? { id: id[1] } : {}),
            name: block.name,
            arguments: JSON.stringify(block.arguments ?? {}),
          });
        }
      }
      continue;
    }

    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const callId = message.toolCallId.split("|")[0];
      const output = Array.isArray(message.content)
        ? message.content
            .filter(
              (item) => isRecord(item) && item.type === "text" && typeof item.text === "string",
            )
            .map((item) => item.text)
            .join("\\n")
        : String(message.content ?? "");
      input.push({ type: "function_call_output", call_id: callId, output });
    }
  }

  return input;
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

/** Compact a response chain or supplied provider input without invoking Pi local compaction. */
export async function compactResponseChain(
  model: Model<any>,
  auth: RequestAuth,
  options: ManualCompactionOptionsInput = {},
): Promise<ManualCompactionResult> {
  const compactOptions: ManualCompactionOptions =
    typeof options === "function" ? { fetch: options } : options;
  const plan = await compactionLifecycle.manualCompactionPlan(model, compactOptions.input);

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

  let usedPreviousResponseId = plan.kind === "previous-response";
  let result = await request(
    plan.kind === "previous-response"
      ? { model: model.id, previous_response_id: plan.responseId }
      : { model: model.id, input: plan.input },
  );

  if (
    usedPreviousResponseId &&
    !result.response.ok &&
    compactOptions.input !== undefined &&
    isPreviousResponseIdUnsupported(result.response, result.body)
  ) {
    await compactionLifecycle.recordManualContinuationUnsupported(model, plan.token);
    usedPreviousResponseId = false;
    result = await request({ model: model.id, input: compactOptions.input });
  }

  if (!result.response.ok) {
    throw new Error(`Server compaction failed: ${errorMessage(result.response, result.body)}`);
  }
  if (!isRecord(result.body) || typeof result.body.id !== "string" || !result.body.id) {
    throw new Error("Server compaction returned no response id.");
  }

  await compactionLifecycle.recordManualCompactionSuccess(
    model,
    plan.token,
    result.body.id,
    usedPreviousResponseId,
  );
  return {
    responseId: result.body.id,
    ...("usage" in result.body ? { usage: result.body.usage } : {}),
  };
}

export async function compactCurrentBranch(
  model: Model<any>,
  auth: RequestAuth,
  ctx: ManualCompactionContext,
  fetch?: FetchFunction,
): Promise<ManualCompactionResult> {
  return compactResponseChain(model, auth, {
    input: buildManualCompactionInput(model, ctx),
    ...(fetch ? { fetch } : {}),
  });
}

export const manualCompaction = {
  compact: compactCurrentBranch,
};
