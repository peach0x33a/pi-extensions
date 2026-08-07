import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  compactResponseChain,
  compressionCapability,
  consumeServerCompaction,
  isEnhanceableModel,
  recordAssistantResponse,
  resetRuntimeState,
  restoreAssistantResponse,
  streamGptEnhancedResponses,
  waitForServerCompaction,
} from "../src/stream";
import {
  cachedPreviousResponseIdCapability,
  recordPreviousResponseIdCapability,
} from "../src/capabilities";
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

beforeEach(() => {
  vi.stubEnv("PI_GPT_ENHANCE_CAPABILITIES_FILE", "/tmp/pi-gpt-enhance-capabilities-test.json");
  rmSync("/tmp/pi-gpt-enhance-capabilities-test.json", { force: true });
});

afterEach(() => {
  resetRuntimeState();
  mocks.stream.mockClear();
  mocks.genericStream.mockClear();
  mocks.modelsConfig = undefined;
  delete (globalThis as Record<symbol, unknown>)[AUTOFILL_REGISTERED_PROVIDERS];
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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

describe("Commands", () => {
  it("does not invoke Pi local compaction when manual server compaction fails", async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(
        (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => {
          commands.set(name, options);
        },
      ),
      on: vi.fn(),
    } as never);
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_before_compaction",
        stopReason: "stop",
      },
      model,
    );
    const fetch = vi.fn(
      async () => new Response("unsupported", { status: 501 }),
    ) as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);
    const notify = vi.fn();
    const compact = vi.fn();

    await commands.get("gpt-enhance")?.handler("compact", {
      model,
      isIdle: () => true,
      compact,
      modelRegistry: { getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "test-key" })) },
      ui: { notify },
      sessionManager: {
        buildContextEntries: () => [
          { type: "message", message: { role: "user", content: "hello" } },
        ],
      },
      getSystemPrompt: () => "system",
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(compact).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("Pi local compaction was not run."),
      "error",
    );
  });

  it("uses Pi's effective compacted branch for manual input", async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(
        (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => {
          commands.set(name, options);
        },
      ),
      on: vi.fn(),
    } as never);
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { message: "input too large" } }), {
        status: 400,
      });
    }) as typeof globalThis.fetch;
    vi.stubGlobal("fetch", fetch);

    await commands.get("gpt-enhance")?.handler("compact", {
      model,
      isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "test-key" })),
      },
      ui: { notify: vi.fn() },
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            message: { role: "user", content: "old history that must be omitted" },
          },
        ],
        buildContextEntries: () => [
          {
            type: "compaction",
            id: "compaction-1",
            parentId: "root",
            timestamp: 1,
            summary: "compacted history",
            firstKeptEntryId: "kept-1",
            tokensBefore: 262545,
          },
          {
            type: "message",
            id: "kept-1",
            parentId: "compaction-1",
            timestamp: 2,
            message: { role: "user", content: "kept turn" },
          },
        ],
      },
      getSystemPrompt: () => "system",
    });

    const input = JSON.stringify(bodies[0]?.input) ?? "";
    expect(input).toContain("compacted history");
    expect(input).toContain("kept turn");
    expect(input).not.toContain("old history that must be omitted");
  });

  it("clears current provider capabilities with update", async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(
        (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => {
          commands.set(name, options);
        },
      ),
      on: vi.fn(),
    } as never);
    await recordPreviousResponseIdCapability(model, "unsupported");
    const notify = vi.fn();

    await commands.get("gpt-enhance")?.handler("update", { model, ui: { notify } });

    await expect(cachedPreviousResponseIdCapability(model)).resolves.toBe("unknown");
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("capability cache cleared"),
      "info",
    );
  });

  it("reports status by default and when explicitly requested", async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(
        (name: string, options: { handler: (args: string, ctx: any) => Promise<void> }) => {
          commands.set(name, options);
        },
      ),
      on: vi.fn(),
    } as never);
    const notify = vi.fn();
    const ctx = { model, ui: { notify } };

    await commands.get("gpt-enhance")?.handler("", ctx);
    await commands.get("gpt-enhance")?.handler("status", ctx);

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenNthCalledWith(
      1,
      "gpt-enhance: metadata enabled; server compaction unknown.",
      "info",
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

  it("uses a successful manual compaction as the next response chain", async () => {
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_before_compaction",
        stopReason: "stop",
      },
      model,
    );
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "cmp_123", usage: { total_tokens: 42 } }), {
          status: 200,
        }),
    ) as typeof globalThis.fetch;

    await expect(
      compactResponseChain(model, { apiKey: "test-key", headers: { "X-Proxy": "proxy" } }, fetch),
    ).resolves.toEqual({ responseId: "cmp_123", usage: { total_tokens: 42 } });
    expect(fetch).toHaveBeenCalledWith("https://example.com/v1/responses/compact", {
      method: "POST",
      headers: {
        "X-Proxy": "proxy",
        Authorization: "Bearer test-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: model.id, previous_response_id: "resp_before_compaction" }),
    });

    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.stream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      {
        model: model.id,
        input: [
          { role: "user", content: "hello" },
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
      },
      model,
    );
    expect(payload).toMatchObject({
      previous_response_id: "cmp_123",
      input: [{ role: "user", content: "next" }],
    });
  });

  it("retries unsupported previous_response_id with full input and caches the fallback", async () => {
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_before_compaction",
        stopReason: "stop",
      },
      model,
    );
    const input = [{ type: "message", role: "user", content: "question" }];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: "previous_response_id is only supported on Responses WebSocket v2",
            },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "cmp_fallback" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cmp_cached" }), { status: 200 }),
      ) as typeof globalThis.fetch;

    await expect(
      compactResponseChain(model, { apiKey: "test-key" }, { input, fetch }),
    ).resolves.toEqual({
      responseId: "cmp_fallback",
    });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      previous_response_id: "resp_before_compaction",
    });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ model: model.id, input });

    resetRuntimeState();
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_after_restart",
        stopReason: "stop",
      },
      model,
    );
    await expect(
      compactResponseChain(model, { apiKey: "test-key" }, { input, fetch }),
    ).resolves.toEqual({
      responseId: "cmp_cached",
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ model: model.id, input });
  });

  it("uses full input when manual compaction has no response chain", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "cmp_full", usage: { total_tokens: 9 } }), {
          status: 200,
        }),
    ) as typeof globalThis.fetch;

    await expect(
      compactResponseChain(
        model,
        { apiKey: "test-key" },
        {
          input: [
            { type: "message", role: "user", content: "question" },
            { type: "message", role: "assistant", content: "answer" },
          ],
          fetch,
        },
      ),
    ).resolves.toEqual({ responseId: "cmp_full", usage: { total_tokens: 9 } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      input: [
        { type: "message", role: "user", content: "question" },
        { type: "message", role: "assistant", content: "answer" },
      ],
    });
  });

  it("leaves capability unknown when manual compaction fails", async () => {
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_before_compaction",
        stopReason: "stop",
      },
      model,
    );
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "not supported" } }), { status: 404 }),
    ) as typeof globalThis.fetch;

    await expect(compactResponseChain(model, { apiKey: "test-key" }, fetch)).rejects.toThrow(
      "Server compaction failed: not supported",
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    expect(compressionCapability(model)).toBe("unknown");
    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.stream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      {
        model: model.id,
        input: [
          { role: "user", content: "hello" },
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
      },
      model,
    );
    expect(payload).not.toHaveProperty("previous_response_id");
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

  it("keeps the last completed response chain after an aborted turn", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const options = mocks.stream.mock.calls[0]?.[2];
    const initialPayload = await options.onPayload(
      {
        model: model.id,
        input: [
          { role: "user", content: "first" },
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
      },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(initialPayload),
    });
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_completed",
        stopReason: "stop",
      },
      model,
    );
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_aborted",
        stopReason: "aborted",
      },
      model,
    );

    const resumedPayload = await options.onPayload(
      {
        model: model.id,
        input: [
          { role: "user", content: "first" },
          { type: "message", role: "assistant", content: "partial" },
          { role: "user", content: "." },
        ],
      },
      model,
    );
    expect(resumedPayload).toMatchObject({
      previous_response_id: "resp_completed",
      input: [{ role: "user", content: "." }],
    });
  });

  it.each([
    ["terminated", "terminated"],
    ["overload", "Our servers are currently overloaded. Please try again later."],
    ["503", 'OpenAI API error (503): {"message":"Service temporarily unavailable"}'],
  ])(
    "keeps the last completed response chain after a transient %s error",
    async (_kind, errorMessage) => {
      const fetch = vi.fn(
        async () => new Response("{}", { status: 200 }),
      ) as typeof globalThis.fetch;
      streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
      const options = mocks.stream.mock.calls.at(-1)?.[2];
      const initialPayload = await options.onPayload(
        { model: model.id, input: [{ role: "user", content: "first" }], store: false },
        model,
      );
      await options.fetch("https://example.com/v1/responses", {
        method: "POST",
        body: JSON.stringify(initialPayload),
      });
      recordAssistantResponse(
        {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          responseId: "resp_completed",
          stopReason: "stop",
        },
        model,
      );
      recordAssistantResponse(
        {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          responseId: "resp_failed",
          stopReason: "error",
          errorMessage,
        },
        model,
      );

      expect(compressionCapability(model)).toBe("supported");
      const resumedPayload = await options.onPayload(
        {
          model: model.id,
          input: [
            { role: "user", content: "first" },
            { type: "message", role: "assistant", content: "partial" },
            { role: "user", content: "." },
          ],
          store: false,
        },
        model,
      );
      expect(resumedPayload).toMatchObject({
        previous_response_id: "resp_completed",
        input: [{ role: "user", content: "." }],
      });
    },
  );

  it("restores the last completed response instead of an aborted history entry", async () => {
    restoreAssistantResponse(model, [
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: "resp_completed",
        stopReason: "stop",
      },
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: "resp_aborted",
        stopReason: "aborted",
      },
    ]);
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ id: "resp_next" }), { status: 200 }),
    ) as typeof globalThis.fetch;
    await compactResponseChain(
      model,
      { apiKey: "test" },
      {
        input: [{ role: "user", content: "." }],
        fetch,
      },
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      previous_response_id: "resp_completed",
    });
  });

  it("detects server compaction and consumes its local reset marker", async () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_compact"}}',
      'data: {"type":"response.output_item.added","item":{"type":"compaction_summary"}}',
      'data: {"type":"response.completed","response":{"id":"resp_compact","status":"completed"}}',
      "data: [DONE]",
      "",
    ].join("\n");
    const fetch = vi.fn(
      async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    ) as typeof globalThis.fetch;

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

    await expect(waitForServerCompaction(model)).resolves.toBe(true);
    await expect(waitForServerCompaction(model)).resolves.toBe(false);
    expect(consumeServerCompaction(model)).toBe(true);
    expect(consumeServerCompaction(model)).toBe(false);

    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await expect(waitForServerCompaction(model)).resolves.toBe(false);
    expect(consumeServerCompaction(model)).toBe(false);
  });

  it("preserves a pending server compaction marker after a transient error", async () => {
    const sse = 'data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n';
    const fetch = vi.fn(
      async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    ) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const options = mocks.stream.mock.calls.at(-1)?.[2];
    const payload = await options.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await expect(waitForServerCompaction(model)).resolves.toBe(true);

    recordAssistantResponse(
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: "resp_failed",
        stopReason: "error",
        errorMessage: "terminated",
      },
      model,
    );
    expect(consumeServerCompaction(model)).toBe(true);
  });

  it("notifies the TUI and writes a local marker after server compaction", async () => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn((event: string, handler: (...args: any[]) => unknown) => {
        handlers.set(event, handler);
      }),
    } as never);

    const sse = 'data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n';
    const fetch = vi.fn(
      async () =>
        new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
    ) as typeof globalThis.fetch;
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

    const notify = vi.fn();
    const extensionContext = { model, hasUI: true, ui: { notify } };
    await handlers.get("message_end")?.(
      {
        message: {
          role: "assistant",
          provider: model.provider,
          api: model.api,
          model: model.id,
          responseId: "resp_compacted",
          stopReason: "stop",
        },
      },
      extensionContext,
    );
    expect(notify).toHaveBeenCalledWith(
      `OpenAI server compaction completed for ${model.provider}/${model.id}.`,
      "warning",
    );
    expect(notify).toHaveBeenCalledTimes(1);

    await handlers.get("message_end")?.(
      {
        message: {
          role: "assistant",
          provider: model.provider,
          api: model.api,
          model: model.id,
          responseId: "resp_after_compacted",
          stopReason: "stop",
        },
      },
      extensionContext,
    );
    expect(notify).toHaveBeenCalledTimes(1);

    expect(
      handlers.get("session_before_compact")?.(
        { preparation: { firstKeptEntryId: "entry-2", tokensBefore: 123 } },
        extensionContext,
      ),
    ).toMatchObject({
      compaction: {
        firstKeptEntryId: "entry-2",
        tokensBefore: 123,
      },
    });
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

  it("caches an explicitly unsupported previous_response_id for normal streams", async () => {
    const probeFetch = vi.fn(
      async () => new Response("{}", { status: 200 }),
    ) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch: probeFetch });
    const probeOptions = mocks.stream.mock.calls.at(-1)?.[2];
    const probePayload = await probeOptions.onPayload(
      { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
      model,
    );
    await probeOptions.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(probePayload),
    });
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_before_unsupported",
        stopReason: "stop",
      },
      model,
    );

    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return bodies.length === 1
        ? new Response(
            JSON.stringify({
              error: {
                message: "previous_response_id is only supported on Responses WebSocket v2",
              },
            }),
            { status: 400 },
          )
        : new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
    const options = mocks.stream.mock.calls.at(-1)?.[2];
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
      previous_response_id: "resp_before_unsupported",
      input: [{ role: "user", content: "next" }],
    });
    expect(bodies[1]).toMatchObject({ input: fullInput, store: true });
    expect(bodies[1]).not.toHaveProperty("previous_response_id");
    await expect(cachedPreviousResponseIdCapability(model)).resolves.toBe("unsupported");

    resetRuntimeState();
    const restartFetch = vi.fn(
      async () => new Response("{}", { status: 200 }),
    ) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch: restartFetch });
    const restartOptions = mocks.stream.mock.calls.at(-1)?.[2];
    const restartPayload = await restartOptions.onPayload(
      { model: model.id, input: fullInput, store: false },
      model,
    );
    await restartOptions.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(restartPayload),
    });
    recordAssistantResponse(
      {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        responseId: "resp_after_restart",
        stopReason: "stop",
      },
      model,
    );
    const cachedContinuationPayload = await restartOptions.onPayload(
      {
        model: model.id,
        input: [
          ...fullInput,
          { type: "message", role: "assistant", content: "answer" },
          { role: "user", content: "next" },
        ],
        store: false,
      },
      model,
    );
    expect(cachedContinuationPayload).not.toHaveProperty("previous_response_id");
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
