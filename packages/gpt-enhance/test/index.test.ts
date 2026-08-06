import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  stream: vi.fn(() => ({ stream: true })),
  genericStream: vi.fn(() => ({ stream: true })),
  modelsConfig: undefined as unknown,
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => {
    if (mocks.modelsConfig !== undefined) return JSON.stringify(mocks.modelsConfig);
    const error = new Error("models.json not found") as NodeJS.ErrnoException;
    error.code = "ENOENT";
    throw error;
  }),
}));

vi.mock("@earendil-works/pi-ai/compat", () => ({
  streamSimple: mocks.genericStream,
  streamSimpleOpenAIResponses: mocks.stream,
}));

import {
  compressionCapability,
  isEnhanceableModel,
  recordAssistantResponse,
  resetRuntimeState,
  streamGptEnhancedResponses,
} from "../src/stream";
import { codexSourceModel, isEligibleGptModelId } from "../src/metadata";
import { loadConfig } from "../src/config";
import gptEnhance, { enhanceConfiguredModel } from "../src/index";

const AUTOFILL_REGISTERED_PROVIDERS = Symbol.for(
  "pi-extensions.autofill-model-metadata.registered-providers",
);

const model = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  api: "openai-responses" as const,
  provider: "proxy",
  baseUrl: "https://example.com/v1",
  reasoning: true,
  input: ["text", "image"] as const,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 272000,
  maxTokens: 128000,
};
const context = {
  systemPrompt: "system",
  messages: [{ role: "user", content: "hello", timestamp: 1 }],
  tools: [],
};

afterEach(() => {
  resetRuntimeState();
  mocks.stream.mockClear();
  mocks.genericStream.mockClear();
  mocks.modelsConfig = undefined;
  delete (globalThis as Record<symbol, unknown>)[AUTOFILL_REGISTERED_PROVIDERS];
  vi.unstubAllEnvs();
});

describe("Configuration", () => {
  it("supports environment overrides without requiring config files", () => {
    vi.stubEnv("PI_GPT_ENHANCE_ENABLED", "false");
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    vi.stubEnv("PI_GPT_ENHANCE_COMPACT_THRESHOLD", "200000");
    vi.stubEnv("PI_GPT_ENHANCE_THRESHOLD_RATIO", "0.8");
    vi.stubEnv("PI_GPT_ENHANCE_NOTIFY", "true");

    expect(loadConfig("/path/without/project/config")).toEqual({
      enabled: false,
      compression: false,
      compactThreshold: 200000,
      thresholdRatio: 0.8,
      notify: true,
    });
  });
});

describe("Codex metadata", () => {
  it("resolves codex sources and accepted GPT aliases", () => {
    expect(isEligibleGptModelId("openai/gpt-5.6-sol")).toBe(true);
    expect(isEligibleGptModelId("anthropic/claude")).toBe(false);
    const sol = codexSourceModel("codex/gpt-5.6-sol");
    expect(sol).toMatchObject({
      contextWindow: 272000,
      compactThreshold: 244800,
      defaultReasoningLevel: "low",
      thinkingLevelMap: { max: "max" },
    });
    expect(sol?.thinkingLevelMap).not.toHaveProperty("ultra");
  });

  it("preserves complete non-GPT metadata without modification", () => {
    const nonGpt = {
      id: "claude-custom",
      name: "Claude Custom",
      reasoning: true,
      input: ["text"],
      cost: { input: 9, output: 10, cacheRead: 1, cacheWrite: 2 },
      contextWindow: 123456,
      maxTokens: 7890,
      compat: { custom: true },
    };
    expect(enhanceConfiguredModel(nonGpt)).toBe(nonGpt);
    expect(enhanceConfiguredModel("claude-custom")).toBeUndefined();
  });

  it("fills only missing GPT metadata and keeps user overrides", () => {
    expect(
      enhanceConfiguredModel({
        id: "gpt-5.6-sol",
        contextWindow: 300000,
        cost: { input: 99 },
      }),
    ).toMatchObject({
      id: "gpt-5.6-sol",
      name: "GPT-5.6 Sol",
      contextWindow: 300000,
      maxTokens: 128000,
      cost: { input: 99, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
    });
  });
});

describe("Provider composition", () => {
  it("registers metadata and the enhanced stream when used alone", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_ENABLED", "true");
    mocks.modelsConfig = {
      providers: {
        proxy: {
          api: "openai-responses",
          baseUrl: "https://example.com/v1",
          models: ["gpt-5.6-sol"],
        },
      },
    };
    const registrations: Array<{ name: string; config: Record<string, unknown> }> = [];

    await gptEnhance(fakePi((name, config) => registrations.push({ name, config })));

    expect(registrations.find(({ name }) => name === "proxy")?.config).toMatchObject({
      api: "openai-responses",
      streamSimple: streamGptEnhancedResponses,
      models: [expect.objectContaining({ id: "gpt-5.6-sol", contextWindow: 272000 })],
    });
  });

  it("adds only the enhanced stream when autofill already owns the models", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_ENABLED", "true");
    mocks.modelsConfig = {
      providers: {
        proxy: {
          api: "openai-responses",
          baseUrl: "https://example.com/v1",
          models: ["gpt-5.6-sol"],
        },
      },
    };
    (globalThis as Record<symbol, unknown>)[AUTOFILL_REGISTERED_PROVIDERS] = new Set([
      "openai",
      "proxy",
    ]);
    const registrations: Array<{ name: string; config: Record<string, unknown> }> = [];

    await gptEnhance(fakePi((name, config) => registrations.push({ name, config })));

    const proxy = registrations.find(({ name }) => name === "proxy")?.config;
    expect(proxy).toMatchObject({
      api: "openai-responses",
      streamSimple: streamGptEnhancedResponses,
    });
    expect(proxy).not.toHaveProperty("models");
    expect(registrations.find(({ name }) => name === "openai")?.config).toHaveProperty(
      "streamSimple",
      streamGptEnhancedResponses,
    );
  });
});

function fakePi(
  registerProvider: (name: string, config: Record<string, unknown>) => void,
): Parameters<typeof gptEnhance>[0] {
  return {
    registerProvider,
    registerCommand: vi.fn(),
    on: vi.fn(),
  } as never;
}

describe("Responses enhancement", () => {
  it("enables only OpenAI Responses GPT model IDs", () => {
    expect(isEnhanceableModel(model)).toBe(true);
    expect(isEnhanceableModel({ ...model, api: "openai-completions" })).toBe(false);
    expect(isEnhanceableModel({ ...model, id: "claude-custom" })).toBe(false);
    expect(isEnhanceableModel({ ...model, id: "openai/gpt-5.6-sol" })).toBe(true);
  });

  it("cancels Pi compaction only after server capability succeeds", async () => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      }),
    } as never);
    const beforeCompact = handlers.get("session_before_compact");
    const extensionContext = { model, hasUI: false, ui: { notify: vi.fn() } };

    expect(await beforeCompact?.({}, extensionContext)).toBeUndefined();

    const fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const options = mocks.stream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(await beforeCompact?.({}, extensionContext)).toEqual({ cancel: true });
  });

  it.each([400, 405, 415, 501])(
    "retries the original payload when probing is rejected with HTTP %i",
    async (status) => {
      const bodies: unknown[] = [];
      const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: bodies.length === 1 ? status : 200 });
      }) as typeof globalThis.fetch;

      streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
      const options = mocks.stream.mock.calls[0]?.[2];
      const payload = await options.onPayload(
        { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
        model,
      );
      await options.fetch("https://example.com/v1/responses", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      expect(bodies[0]).toMatchObject({
        store: true,
        context_management: [{ type: "compaction", compact_threshold: 244800 }],
      });
      expect(bodies[1]).toEqual({
        model: model.id,
        input: [{ role: "user", content: "hello" }],
        store: false,
      });
      expect(compressionCapability(model)).toBe("unsupported");
    },
  );

  it("retries the original payload after a recoverable network failure", async () => {
    const bodies: unknown[] = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) throw new TypeError("connection reset");
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;

    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const options = mocks.stream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty("context_management");
    expect(bodies[1]).toEqual({
      model: model.id,
      input: [{ role: "user", content: "hello" }],
      store: false,
    });
    expect(compressionCapability(model)).toBe("unsupported");
  });

  it("does not retry a user-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetch = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    }) as typeof globalThis.fetch;

    streamGptEnhancedResponses(model, context, {
      apiKey: "test",
      fetch,
      signal: controller.signal,
    });
    const options = mocks.stream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );

    await expect(
      options.fetch("https://example.com/v1/responses", {
        method: "POST",
        body: JSON.stringify(payload),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses previous_response_id and incremental messages after a successful probe", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof globalThis.fetch;

    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const firstOptions = mocks.stream.mock.calls[0]?.[2];
    const firstPayload = await firstOptions.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await firstOptions.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(firstPayload),
    });
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_123",
        stopReason: "stop",
      },
      model,
    );

    const continuedContext = {
      ...context,
      messages: [
        ...context.messages,
        {
          role: "assistant",
          provider: model.provider,
          api: model.api,
          model: model.id,
          responseId: "resp_123",
          stopReason: "stop",
          content: [{ type: "text", text: "answer" }],
          usage: {},
          timestamp: 2,
        },
        { role: "user", content: "next", timestamp: 3 },
      ],
    };
    streamGptEnhancedResponses(model, continuedContext, { apiKey: "test", fetch });

    expect(mocks.stream.mock.calls[1]?.[1].messages).toEqual(continuedContext.messages);
    const nextOptions = mocks.stream.mock.calls[1]?.[2];
    const nextPayload = await nextOptions.onPayload(
      {
        model: model.id,
        input: [
          { role: "developer", content: "system" },
          { role: "user", content: "hello" },
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
        store: false,
      },
      model,
    );
    expect(nextPayload).toMatchObject({
      previous_response_id: "resp_123",
      input: [{ role: "user", content: "next" }],
      store: true,
    });
  });

  it("retries a stale response chain with the full compressed transcript", async () => {
    const initialFetch = vi.fn(
      async () => new Response("{}", { status: 200 }),
    ) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch: initialFetch });
    const initialOptions = mocks.stream.mock.calls[0]?.[2];
    const initialPayload = await initialOptions.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await initialOptions.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(initialPayload),
    });
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_stale",
        stopReason: "stop",
      },
      model,
    );

    const bodies: Array<Record<string, unknown>> = [];
    const retryFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 404 : 200 });
    }) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch: retryFetch });
    const options = mocks.stream.mock.calls[1]?.[2];
    const fullInput = [
      { role: "developer", content: "system" },
      { role: "user", content: "hello" },
      { type: "message", role: "assistant", content: "answer" },
      { role: "user", content: "next" },
    ];
    const payload = await options.onPayload(
      { model: model.id, input: fullInput, store: false },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(bodies[0]).toMatchObject({
      previous_response_id: "resp_stale",
      input: [{ role: "user", content: "next" }],
    });
    expect(bodies[1]).toMatchObject({ input: fullInput, store: true });
    expect(bodies[1]).not.toHaveProperty("previous_response_id");
    expect(compressionCapability(model)).toBe("supported");
  });

  it("keeps response IDs isolated by base URL", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof globalThis.fetch;
    const otherModel = { ...model, baseUrl: "https://other.example.com/v1" };

    for (const candidate of [model, otherModel]) {
      streamGptEnhancedResponses(candidate, context, { apiKey: "test", fetch });
      const options = mocks.stream.mock.calls.at(-1)?.[2];
      const payload = await options.onPayload(
        { model: candidate.id, input: [{ role: "user", content: "hello" }], store: false },
        candidate,
      );
      await options.fetch(`${candidate.baseUrl}/responses`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
    }

    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_first_backend",
        stopReason: "stop",
      },
      model,
    );
    streamGptEnhancedResponses(otherModel, context, { apiKey: "test", fetch });
    const otherOptions = mocks.stream.mock.calls.at(-1)?.[2];
    const otherPayload = await otherOptions.onPayload(
      {
        model: otherModel.id,
        input: [
          { role: "user", content: "hello" },
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
        store: false,
      },
      otherModel,
    );

    expect(otherPayload).not.toHaveProperty("previous_response_id");
  });

  it("delegates model-level API overrides to Pi's generic dispatcher", () => {
    const overriddenModel = { ...model, api: "anthropic-messages" as const };
    streamGptEnhancedResponses(overriddenModel, context, { apiKey: "test" });
    expect(mocks.genericStream).toHaveBeenCalledWith(overriddenModel, context, {
      apiKey: "test",
    });
    expect(mocks.stream).not.toHaveBeenCalled();
  });
});
