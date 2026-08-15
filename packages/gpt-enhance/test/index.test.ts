import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { compactionLifecycle } from "../src/lifecycle";
import { manualCompaction } from "../src/manual-compaction";
import { streamGptEnhancedResponses } from "../src/stream";
import * as streamModule from "../src/stream";
import {
  cachedPreviousResponseIdCapability,
  cachedResponsesCapabilitySync,
  recordPreviousResponseIdCapability,
  recordResponsesCapability,
} from "../src/capabilities";
import { codexSourceModel, isEligibleGptModelId } from "../src/metadata";
import { loadConfig } from "../src/config";
import { promoteSystemPromptToInstructions } from "../src/instructions";
import gptEnhance, { enhanceConfiguredModel } from "../src/index";

const AUTOFILL_REGISTERED_PROVIDERS = Symbol.for(
  "pi-extensions.autofill-model-metadata.registered-providers",
);
const testDirectory = mkdtempSync(join(tmpdir(), "pi-gpt-enhance-index-"));
const capabilityPath = join(testDirectory, "capabilities.json");
const preferencePath = join(testDirectory, "preferences.json");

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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function responseWithInspection(text: Promise<string>): Response {
  const response = new Response("", { status: 200 });
  vi.spyOn(response, "clone").mockReturnValue({ text: () => text } as unknown as Response);
  return response;
}

function assistantResponse(responseId: string) {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    responseId,
    stopReason: "stop",
  };
}

beforeEach(() => {
  vi.stubEnv("HOME", testDirectory);
  vi.stubEnv("PI_GPT_ENHANCE_CAPABILITIES_FILE", capabilityPath);
  vi.stubEnv("PI_GPT_ENHANCE_PREFERENCES_FILE", preferencePath);
  rmSync(capabilityPath, { force: true });
  rmSync(preferencePath, { force: true });
  rmSync(`${preferencePath}.lock`, { force: true, recursive: true });
});

afterEach(() => {
  compactionLifecycle.reset();
  mocks.stream.mockClear();
  mocks.genericStream.mockClear();
  mocks.modelsConfig = undefined;
  delete (globalThis as Record<symbol, unknown>)[AUTOFILL_REGISTERED_PROVIDERS];
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => {
  rmSync(testDirectory, { force: true, recursive: true });
});

describe("Configuration", () => {
  it("uses safe feature defaults and shows the status bar", () => {
    vi.stubEnv("HOME", testDirectory);
    expect(loadConfig(join(testDirectory, "missing-project"))).toMatchObject({
      applyPatch: false,
      promoteSystemPromptToInstructions: true,
      statusBar: true,
    });
  });

  it("loads prompt promotion and status bar preferences from project config", () => {
    const projectDirectory = join(testDirectory, "project-config");
    const configDirectory = join(projectDirectory, ".pi");
    mkdirSync(configDirectory, { recursive: true });
    writeFileSync(
      join(configDirectory, "gpt-enhance.json"),
      JSON.stringify({
        promoteSystemPromptToInstructions: false,
        statusBar: false,
      }),
    );

    expect(loadConfig(projectDirectory)).toMatchObject({
      promoteSystemPromptToInstructions: false,
      statusBar: false,
    });
  });

  it("supports environment overrides without requiring config files", () => {
    vi.stubEnv("PI_GPT_ENHANCE_ENABLED", "false");
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    vi.stubEnv("PI_GPT_ENHANCE_COMPACT_THRESHOLD", "200000");
    vi.stubEnv("PI_GPT_ENHANCE_THRESHOLD_RATIO", "0.8");
    vi.stubEnv("PI_GPT_ENHANCE_NOTIFY", "true");
    vi.stubEnv("PI_GPT_ENHANCE_APPLY_PATCH", "true");
    vi.stubEnv("PI_GPT_ENHANCE_PROMOTE_SYSTEM_PROMPT_TO_INSTRUCTIONS", "false");
    vi.stubEnv("PI_GPT_ENHANCE_STATUS_BAR", "false");

    expect(loadConfig("/path/without/project/config")).toEqual({
      enabled: false,
      compression: false,
      applyPatch: true,
      promoteSystemPromptToInstructions: false,
      compactThreshold: 200000,
      thresholdRatio: 0.8,
      notify: true,
      statusBar: false,
    });
  });
});

describe("Instructions promotion", () => {
  it("moves only a leading non-empty developer/system string without mutation", () => {
    const payload = {
      model: model.id,
      input: [
        { role: "developer", content: "  system policy  " },
        { role: "user", content: "hello" },
      ],
    };
    const result = promoteSystemPromptToInstructions(payload) as Record<string, unknown>;

    expect(result).toEqual({
      model: model.id,
      instructions: "  system policy  ",
      input: [{ role: "user", content: "hello" }],
    });
    expect(payload).toEqual({
      model: model.id,
      input: [
        { role: "developer", content: "  system policy  " },
        { role: "user", content: "hello" },
      ],
    });
  });

  it.each([
    { instructions: "existing", input: [{ role: "developer", content: "new" }] },
    {
      input: [
        { role: "user", content: "first" },
        { role: "developer", content: "later" },
      ],
    },
    { input: [{ role: "developer", content: [{ type: "input_text", text: "structured" }] }] },
    { input: [{ role: "system", content: "   " }] },
    { input: "not-an-array" },
    null,
  ])("leaves non-promotable payloads unchanged: %o", (payload) => {
    expect(promoteSystemPromptToInstructions(payload)).toBe(payload);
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
  it("keeps apply_patch off by default and defers opt-in registration to lifecycle sync", async () => {
    const defaultRegisterTool = vi.fn();
    await gptEnhance({
      ...fakePi(vi.fn()),
      registerTool: defaultRegisterTool,
    } as never);
    expect(defaultRegisterTool).not.toHaveBeenCalled();

    vi.stubEnv("PI_GPT_ENHANCE_APPLY_PATCH", "true");
    const allTools: Array<Record<string, unknown>> = [];
    const activeTools = ["read"];
    const registerTool = vi.fn((definition: { name: string }) => {
      allTools.push({
        name: definition.name,
        sourceInfo: {
          path: "/extension/gpt-enhance",
          source: "package",
          scope: "project",
          origin: "package",
          baseDir: "/extension",
        },
      });
    });
    const on = vi.fn();
    const optInPi = {
      ...fakePi(vi.fn()),
      registerTool,
      getAllTools: vi.fn(() => allTools),
      getActiveTools: vi.fn(() => [...activeTools]),
      setActiveTools: vi.fn((next: string[]) => {
        activeTools.splice(0, activeTools.length, ...next);
      }),
      on,
    };
    await gptEnhance(optInPi as never);

    expect(registerTool).not.toHaveBeenCalled();
    expect(on.mock.calls.map(([event]) => event)).toContain("before_agent_start");
    const sessionStart = on.mock.calls.find(([event]) => event === "session_start")?.[1] as
      ((event: unknown, ctx: { model: unknown }) => void) | undefined;
    expect(sessionStart).toBeTypeOf("function");
    sessionStart?.({ type: "session_start", reason: "startup" }, { model });
    expect(registerTool).toHaveBeenCalledOnce();
    expect(activeTools).toContain("apply_patch");
  });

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
  it("completes every supported subcommand with descriptions", async () => {
    const commands = new Map<
      string,
      {
        getArgumentCompletions?: (
          prefix: string,
        ) =>
          | Array<{ value: string; label: string; description?: string }>
          | null
          | Promise<Array<{ value: string; label: string; description?: string }> | null>;
        handler: (args: string, ctx: any) => Promise<void>;
      }
    >();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn((name: string, options: any) => commands.set(name, options)),
      on: vi.fn(),
    } as never);
    const complete = commands.get("gpt-enhance")?.getArgumentCompletions;

    await expect(Promise.resolve(complete?.(""))).resolves.toEqual([
      { value: "status", label: "status", description: "Show enhancement status" },
      { value: "fast", label: "fast", description: "Toggle Fast mode" },
      {
        value: "update",
        label: "update",
        description: "Clear the compaction capability cache",
      },
      {
        value: "compact",
        label: "compact",
        description: "Compact the server response chain",
      },
    ]);
    await expect(Promise.resolve(complete?.("C"))).resolves.toEqual([
      {
        value: "compact",
        label: "compact",
        description: "Compact the server response chain",
      },
    ]);
    await expect(Promise.resolve(complete?.("status "))).resolves.toBeNull();
    await expect(Promise.resolve(complete?.("missing"))).resolves.toBeNull();
  });

  it("delegates compact to the manual-compaction operation without invoking Pi compaction", async () => {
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
    const compactOperation = vi
      .spyOn(manualCompaction, "compact")
      .mockResolvedValue({ responseId: "cmp_command" });
    const notify = vi.fn();
    const compact = vi.fn();
    const auth = { ok: true as const, apiKey: "test-key", headers: { "X-Proxy": "proxy" } };
    const ctx = {
      model,
      isIdle: () => true,
      compact,
      modelRegistry: { getApiKeyAndHeaders: vi.fn(async () => auth) },
      ui: { notify },
      sessionManager: { buildContextEntries: () => [] },
      getSystemPrompt: () => "system",
    };

    await commands.get("gpt-enhance")?.handler("compact", ctx);

    expect(compactOperation).toHaveBeenCalledOnce();
    expect(compactOperation).toHaveBeenCalledWith(model, auth, ctx, {
      promoteSystemPromptToInstructions: true,
    });
    expect(compact).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      [
        "gpt-enhance / compact",
        "  model     proxy/gpt-5.6-sol",
        "  state     completed",
        "  response  cmp_command",
      ].join("\n"),
      "info",
    );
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
      [
        "gpt-enhance / update",
        "  model         proxy/gpt-5.6-sol",
        "  cache         cleared",
        "  next request  will probe support",
      ].join("\n"),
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
      [
        "gpt-enhance",
        "  model           proxy/gpt-5.6-sol",
        "  metadata        on",
        "  server compact  not probed",
        "  fast mode       off",
        "  instructions    on",
        "  apply_patch     off",
        "  status bar      on",
      ].join("\n"),
      "info",
    );
  });

  it("reports unsupported server compaction as an informational status", async () => {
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
    await recordResponsesCapability(model, "unsupported");
    compactionLifecycle.prepareStream(model, undefined);
    const notify = vi.fn();

    await commands.get("gpt-enhance")?.handler("status", { model, ui: { notify } });

    expect(notify).toHaveBeenCalledWith(
      [
        "gpt-enhance",
        "  model           proxy/gpt-5.6-sol",
        "  metadata        on",
        "  server compact  unsupported",
        "  fast mode       off",
        "  instructions    on",
        "  apply_patch     off",
        "  status bar      on",
      ].join("\n"),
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

describe("Stream compatibility", () => {
  it("retains the public lifecycle exports and their wait, consume, and restore semantics", async () => {
    const legacyFunctions = [
      "isEnhanceableModel",
      "compressionCapability",
      "isCompressionActive",
      "recordAssistantResponse",
      "restoreAssistantResponse",
      "clearContinuationState",
      "waitForServerCompaction",
      "consumeServerCompaction",
      "hasServerResponseChain",
      "refreshCachedCapabilities",
      "resetRuntimeState",
    ] as const;
    for (const name of legacyFunctions) {
      expect(streamModule[name]).toBeTypeOf("function");
    }

    const capability: streamModule.CompressionCapability =
      streamModule.compressionCapability(model);
    expect(capability).toBe("unknown");
    streamModule.restoreAssistantResponse(model, [
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: "resp_legacy",
        stopReason: "stop",
      },
    ]);
    expect(streamModule.hasServerResponseChain(model)).toBe(true);
    streamModule.clearContinuationState();
    expect(streamModule.hasServerResponseChain(model)).toBe(false);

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

    await expect(streamModule.waitForServerCompaction(model)).resolves.toBe(true);
    await expect(streamModule.waitForServerCompaction(model)).resolves.toBe(false);
    expect(streamModule.consumeServerCompaction(model)).toBe(true);
    expect(streamModule.consumeServerCompaction(model)).toBe(false);
  });

  it("retains compactResponseChain with its legacy fetch shorthand", async () => {
    await compactionLifecycle.finishMessage(
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        responseId: "resp_legacy_compact",
        stopReason: "stop",
      },
      model,
    );
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ id: "cmp_legacy" }), { status: 200 }),
    ) as typeof globalThis.fetch;

    await expect(
      streamModule.compactResponseChain(model, { apiKey: "test-key" }, fetch),
    ).resolves.toEqual({ responseId: "cmp_legacy" });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      previous_response_id: "resp_legacy_compact",
    });
  });
});

describe("Responses enhancement", () => {
  it("promotes instructions before the final provider hook", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    const seen: unknown[] = [];
    const onPayload = vi.fn((payload: unknown) => {
      seen.push(structuredClone(payload));
      return payload;
    });
    streamGptEnhancedResponses(model, context, { apiKey: "test", onPayload });
    const options = mocks.genericStream.mock.calls.at(-1)?.[2];
    const result = await options.onPayload(
      {
        model: model.id,
        input: [
          { role: "developer", content: "system" },
          { role: "user", content: "hello" },
        ],
      },
      model,
    );

    expect(seen).toEqual([
      {
        model: model.id,
        instructions: "system",
        input: [{ role: "user", content: "hello" }],
      },
    ]);
    expect(result).toEqual(seen[0]);
  });

  it("preserves the input shape when prompt promotion is disabled", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    vi.stubEnv("PI_GPT_ENHANCE_PROMOTE_SYSTEM_PROMPT_TO_INSTRUCTIONS", "false");
    const onPayload = vi.fn((payload: unknown) => payload);
    streamGptEnhancedResponses(model, context, { apiKey: "test", onPayload });
    const options = mocks.genericStream.mock.calls.at(-1)?.[2];
    const input = [
      { role: "developer", content: "system" },
      { role: "user", content: "hello" },
    ];
    await options.onPayload({ model: model.id, input }, model);

    expect(onPayload).toHaveBeenCalledWith({ model: model.id, input }, model);
  });

  it("does not duplicate a preexisting instructions value", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    const onPayload = vi.fn((payload: unknown) => payload);
    streamGptEnhancedResponses(model, context, { apiKey: "test", onPayload });
    const options = mocks.genericStream.mock.calls.at(-1)?.[2];
    const payload = {
      model: model.id,
      instructions: "provider instructions",
      input: [
        { role: "developer", content: "system" },
        { role: "user", content: "hello" },
      ],
    };
    await options.onPayload(payload, model);

    expect(onPayload).toHaveBeenCalledWith(payload, model);
  });

  it("enables only OpenAI Responses GPT model IDs", () => {
    expect(compactionLifecycle.isEligible(model)).toBe(true);
    expect(compactionLifecycle.isEligible({ ...model, api: "openai-completions" })).toBe(false);
    expect(compactionLifecycle.isEligible({ ...model, id: "claude-custom" })).toBe(false);
    expect(compactionLifecycle.isEligible({ ...model, id: "openai/gpt-5.6-sol" })).toBe(true);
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
      expect(compactionLifecycle.capability(model)).toBe("unsupported");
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
    expect(compactionLifecycle.capability(model)).toBe("unsupported");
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
    await compactionLifecycle.finishMessage(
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
    await compactionLifecycle.finishMessage(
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
      await compactionLifecycle.finishMessage(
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
      await compactionLifecycle.finishMessage(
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

      expect(compactionLifecycle.capability(model)).toBe("supported");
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

    await expect(compactionLifecycle.finishMessage({}, model)).resolves.toEqual({
      kind: "server-compacted",
      provider: model.provider,
      modelId: model.id,
    });
    await expect(compactionLifecycle.finishMessage({}, model)).resolves.toEqual({ kind: "none" });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "write-server-marker",
    });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "cancel-local",
      notifyActive: false,
      provider: model.provider,
      modelId: model.id,
    });

    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    await expect(compactionLifecycle.finishMessage({}, model)).resolves.toEqual({ kind: "none" });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "cancel-local",
      notifyActive: false,
      provider: model.provider,
      modelId: model.id,
    });
  });

  it("ignores delayed server compaction inspection after context clear", async () => {
    const inspection = deferred<string>();
    const fetch = vi.fn(async () =>
      responseWithInspection(inspection.promise),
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

    compactionLifecycle.clearContext();
    inspection.resolve(
      'data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n',
    );
    await inspection.promise;
    await Promise.resolve();

    await expect(compactionLifecycle.finishMessage({}, model)).resolves.toEqual({ kind: "none" });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "cancel-local",
      notifyActive: false,
      provider: model.provider,
      modelId: model.id,
    });
  });

  it("awaits concurrent inspections and observes a delayed compaction item", async () => {
    const firstInspection = deferred<string>();
    const secondInspection = deferred<string>();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(responseWithInspection(firstInspection.promise))
      .mockResolvedValueOnce(
        responseWithInspection(secondInspection.promise),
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
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    let finished = false;
    const outcome = compactionLifecycle.finishMessage({}, model).then((result) => {
      finished = true;
      return result;
    });
    firstInspection.resolve("{}");
    await firstInspection.promise;
    await Promise.resolve();
    expect(finished).toBe(false);

    secondInspection.resolve(
      'data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n',
    );
    await expect(outcome).resolves.toEqual({
      kind: "server-compacted",
      provider: model.provider,
      modelId: model.id,
    });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "write-server-marker",
    });
  });

  it("ignores message_end state after its inspection wait crosses a context clear", async () => {
    const inspection = deferred<string>();
    const fetch = vi.fn(async () =>
      responseWithInspection(inspection.promise),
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

    const finishing = compactionLifecycle.finishMessage(assistantResponse("resp_stale"), model);
    compactionLifecycle.clearContext();
    await compactionLifecycle.finishMessage(assistantResponse("resp_fresh"), model);
    inspection.resolve(
      'data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n',
    );

    await expect(finishing).resolves.toEqual({ kind: "none" });
    await expect(
      compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "fallback" }]),
    ).resolves.toMatchObject({ kind: "previous-response", responseId: "resp_fresh" });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "cancel-local",
      notifyActive: false,
      provider: model.provider,
      modelId: model.id,
    });
  });

  it.each([
    ["clear", true],
    ["restore", true],
    ["reset", false],
    ["refresh", false],
  ] as const)(
    "keeps delayed automatic stream results from mutating fresh state after %s",
    async (transition, preserveCapability) => {
      const response = deferred<Response>();
      const fetch = vi.fn(() => response.promise) as unknown as typeof globalThis.fetch;
      streamGptEnhancedResponses(model, context, { apiKey: "test", fetch });
      const options = mocks.stream.mock.calls.at(-1)?.[2];
      const payload = await options.onPayload(
        { model: model.id, input: [{ role: "user", content: "hello" }], store: false },
        model,
      );
      const pendingRequest = options.fetch("https://example.com/v1/responses", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

      if (transition === "clear") {
        compactionLifecycle.clearContext();
        await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_clear"), model);
      } else if (transition === "restore") {
        compactionLifecycle.restoreContext(model, [assistantResponse("resp_fresh_restore")]);
      } else if (transition === "reset") {
        compactionLifecycle.reset();
        await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_reset"), model);
      } else {
        await compactionLifecycle.refreshCapabilities(model);
        await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_refresh"), model);
      }

      response.resolve(
        new Response('data: {"type":"response.output_item.added","item":{"type":"compaction"}}\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      );
      await pendingRequest;

      const expectedCapability = preserveCapability ? "supported" : "unknown";
      expect(compactionLifecycle.capability(model)).toBe(expectedCapability);
      expect(cachedResponsesCapabilitySync(model)).toBe(expectedCapability);
      await expect(
        compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "fallback" }]),
      ).resolves.toMatchObject({
        kind: "previous-response",
        responseId: `resp_fresh_${transition}`,
      });
      expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual(
        preserveCapability
          ? {
              kind: "cancel-local",
              notifyActive: false,
              provider: model.provider,
              modelId: model.id,
            }
          : { kind: "pass-through" },
      );
    },
  );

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
    await expect(
      compactionLifecycle.finishMessage(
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
      ),
    ).resolves.toEqual({
      kind: "server-compacted",
      provider: model.provider,
      modelId: model.id,
    });
    expect(compactionLifecycle.beforeLocalCompaction(model, false)).toEqual({
      kind: "write-server-marker",
    });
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
    await compactionLifecycle.finishMessage(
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
    await compactionLifecycle.finishMessage(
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
    const hookPayloads: Array<Record<string, unknown>> = [];
    const onPayload = vi.fn((payload: unknown) => {
      const requestPayload = payload as Record<string, unknown>;
      hookPayloads.push(structuredClone(requestPayload));
      requestPayload.store = false;
    });
    streamGptEnhancedResponses(model, context, {
      apiKey: "test",
      fetch: retryFetch,
      onPayload,
    });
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
    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(hookPayloads[0]).toMatchObject({
      previous_response_id: "resp_stale",
      input: [{ role: "user", content: "next" }],
    });
    expect(hookPayloads[1]).toMatchObject({
      input: fullInput.slice(1),
      instructions: "system",
    });
    expect(hookPayloads[1]).not.toHaveProperty("previous_response_id");
    expect(bodies[1]).toMatchObject({
      input: fullInput.slice(1),
      instructions: "system",
      store: false,
    });
    expect(bodies[1]).not.toHaveProperty("previous_response_id");
    expect(compactionLifecycle.capability(model)).toBe("supported");
  });

  it("removes a preexisting continuation before the retry final hook", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 409 : 200 });
    }) as typeof globalThis.fetch;
    const hookPayloads: Array<Record<string, unknown>> = [];
    const onPayload = vi.fn((payload: unknown) => {
      hookPayloads.push(structuredClone(payload as Record<string, unknown>));
    });
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch, onPayload });
    const options = mocks.stream.mock.calls.at(-1)?.[2];
    const fullInput = [
      { role: "user", content: "hello" },
      { type: "message", role: "assistant", content: "answer" },
      { role: "user", content: "next" },
    ];
    const payload = await options.onPayload(
      {
        model: model.id,
        input: fullInput,
        store: false,
        previous_response_id: "provider_owned",
      },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(hookPayloads[0]).toMatchObject({ previous_response_id: "provider_owned" });
    expect(hookPayloads[1]).toMatchObject({ input: fullInput });
    expect(hookPayloads[1]).not.toHaveProperty("previous_response_id");
    expect(bodies[1]).not.toHaveProperty("previous_response_id");
  });

  it("disables server compaction when previous_response_id is unsupported", async () => {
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
    await compactionLifecycle.finishMessage(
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
    expect(bodies[1]).toEqual({
      model: model.id,
      input: fullInput.slice(1),
      instructions: "system",
      store: false,
    });
    expect(compactionLifecycle.capability(model)).toBe("unsupported");
    await expect(cachedPreviousResponseIdCapability(model)).resolves.toBe("unsupported");

    compactionLifecycle.reset();
    const enhancedCalls = mocks.stream.mock.calls.length;
    const genericCalls = mocks.genericStream.mock.calls.length;
    const restartFetch = vi.fn(
      async () => new Response("{}", { status: 200 }),
    ) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch: restartFetch });

    expect(mocks.stream).toHaveBeenCalledTimes(enhancedCalls);
    expect(mocks.genericStream).toHaveBeenCalledTimes(genericCalls + 1);
    expect(mocks.genericStream).toHaveBeenLastCalledWith(
      model,
      context,
      expect.objectContaining({
        apiKey: "test",
        fetch: restartFetch,
        onPayload: expect.any(Function),
      }),
    );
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

    await compactionLifecycle.finishMessage(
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
