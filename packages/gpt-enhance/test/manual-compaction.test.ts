import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as capabilities from "../src/capabilities";
import {
  cachedPreviousResponseIdCapabilitySync,
  cachedResponsesCapabilitySync,
} from "../src/capabilities";
import { compactionLifecycle } from "../src/lifecycle";
import {
  buildManualCompactionInput,
  compactCurrentBranch,
  compactResponseChain,
} from "../src/manual-compaction";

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

const timestamp = "2026-01-01T00:00:00.000Z";
const testDirectory = mkdtempSync(join(tmpdir(), "pi-gpt-enhance-manual-"));
const capabilityPath = join(testDirectory, "capabilities.json");

function contextEntries(entries: unknown[], systemPrompt = "system") {
  return {
    sessionManager: {
      buildContextEntries: () => entries,
    },
    getSystemPrompt: () => systemPrompt,
  } as never;
}

function messageEntry(id: string, message: unknown, parentId: string | null = null) {
  return { type: "message", id, parentId, timestamp, message };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function assistantResponse(responseId: string) {
  return {
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    responseId,
    stopReason: "stop",
  };
}

beforeEach(() => {
  vi.stubEnv("HOME", testDirectory);
  vi.stubEnv("PI_GPT_ENHANCE_CAPABILITIES_FILE", capabilityPath);
  rmSync(capabilityPath, { force: true });
});

afterEach(() => {
  compactionLifecycle.reset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(() => {
  rmSync(testDirectory, { force: true, recursive: true });
});

describe("manual compaction transcript", () => {
  it("uses Pi's effective compaction boundary and excludes pre-compaction history", async () => {
    const entries = [
      {
        type: "compaction",
        id: "compaction-1",
        parentId: "old-message",
        timestamp,
        summary: "compacted history",
        firstKeptEntryId: "kept-1",
        tokensBefore: 262545,
      },
      messageEntry("kept-1", { role: "user", content: "kept turn", timestamp: 1 }, "compaction-1"),
    ];
    const ctx = {
      ...contextEntries(entries),
      getBranch: () => [
        messageEntry("old-message", {
          role: "user",
          content: "old history that must be omitted",
          timestamp: 0,
        }),
      ],
    } as never;
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: "cmp_effective" }), { status: 200 });
    }) as typeof globalThis.fetch;

    await compactCurrentBranch(model, { apiKey: "test-key" }, ctx, fetch);

    expect(bodies[0]?.instructions).toBe("system");
    const input = JSON.stringify(bodies[0]?.input) ?? "";
    expect(input).toContain("compacted history");
    expect(input).toContain("kept turn");
    expect(input).not.toContain("old history that must be omitted");
    expect(input).not.toContain('"role":"developer"');
  });

  it.each([
    [true, undefined, "developer"],
    [true, { supportsDeveloperRole: false }, "system"],
    [false, undefined, "system"],
  ])(
    "uses the expected system role when reasoning=%s and compat=%o",
    (reasoning, compat, expectedRole) => {
      const input = buildManualCompactionInput(
        { ...model, reasoning, ...(compat ? { compat } : {}) },
        contextEntries([messageEntry("user-1", { role: "user", content: "hello", timestamp: 1 })]),
      ) as Array<Record<string, unknown>>;

      expect(input[0]).toEqual({ role: expectedRole, content: "system" });
    },
  );

  it("converts thinking signatures, tool calls/results, images, and sanitized text", () => {
    const validThinking = {
      type: "reasoning",
      id: "rs_123",
      encrypted_content: "encrypted",
      summary: [],
    };
    const entries = [
      messageEntry("user-1", {
        role: "user",
        timestamp: 1,
        content: [
          { type: "text", text: "user \uD800 text" },
          { type: "image", data: "aGVsbG8=", mimeType: "image/jpeg" },
          { type: "image", data: "cG5n" },
          { type: "text", text: 42 },
          { type: "unknown", value: "ignored" },
        ],
      }),
      messageEntry(
        "assistant-1",
        {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: 2,
          stopReason: "toolUse",
          usage: {},
          content: [
            {
              type: "thinking",
              thinking: "private",
              thinkingSignature: JSON.stringify(validThinking),
            },
            { type: "thinking", thinking: "bad", thinkingSignature: "{malformed" },
            { type: "text", text: "assistant \uDFFF text" },
            {
              type: "toolCall",
              id: "call_123|fc_456",
              name: "read",
              arguments: { path: "README.md" },
            },
            { type: "toolCall", id: "ignored", arguments: {} },
          ],
        },
        "user-1",
      ),
      messageEntry(
        "tool-1",
        {
          role: "toolResult",
          toolCallId: "call_123|fc_456",
          toolName: "read",
          timestamp: 3,
          isError: false,
          content: [
            { type: "text", text: "first" },
            { type: "image", data: "ignored", mimeType: "image/png" },
            { type: "text", text: "second" },
          ],
        },
        "assistant-1",
      ),
    ];

    expect(buildManualCompactionInput(model, contextEntries(entries, "system \uD800"))).toEqual([
      { role: "developer", content: "system \uFFFD" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "user \uFFFD text" },
          {
            type: "input_image",
            detail: "auto",
            image_url: "data:image/jpeg;base64,aGVsbG8=",
          },
          {
            type: "input_image",
            detail: "auto",
            image_url: "data:image/png;base64,cG5n",
          },
        ],
      },
      validThinking,
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "assistant \uFFFD text", annotations: [] }],
        status: "completed",
      },
      {
        type: "function_call",
        call_id: "call_123",
        id: "fc_456",
        name: "read",
        arguments: JSON.stringify({ path: "README.md" }),
      },
      { type: "function_call_output", call_id: "call_123", output: "first\\nsecond" },
    ]);
  });

  it("rejects an empty effective conversation with the existing error", () => {
    expect(() => buildManualCompactionInput(model, contextEntries([]))).toThrow(
      "No conversation messages are available for server compaction.",
    );
  });
});

describe("manual compaction transport", () => {
  it("preserves one instructions value across unsupported continuation fallback", async () => {
    await compactionLifecycle.finishMessage(assistantResponse("resp_before_compaction"), model);
    const ctx = contextEntries([
      messageEntry("user-1", { role: "user", content: "question", timestamp: 1 }),
    ]);
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return bodies.length === 1
        ? new Response(
            JSON.stringify({
              error: { message: "previous_response_id is not supported here" },
            }),
            { status: 400 },
          )
        : new Response(JSON.stringify({ id: "cmp_fallback" }), { status: 200 });
    }) as typeof globalThis.fetch;

    await compactCurrentBranch(model, { apiKey: "test-key" }, ctx, fetch);

    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({
      model: model.id,
      instructions: "system",
      previous_response_id: "resp_before_compaction",
    });
    expect(bodies[1]).toMatchObject({
      model: model.id,
      instructions: "system",
      input: [{ role: "user", content: [{ type: "input_text", text: "question" }] }],
    });
    expect(bodies[1]).not.toHaveProperty("previous_response_id");
  });

  it("can preserve the leading prompt when promotion is disabled", async () => {
    const ctx = contextEntries([
      messageEntry("user-1", { role: "user", content: "question", timestamp: 1 }),
    ]);
    const fetch = vi.fn(
      async (_input: unknown, init?: RequestInit) =>
        new Response(JSON.stringify({ id: "cmp_no_promotion" }), { status: 200 }),
    ) as typeof globalThis.fetch;

    await compactCurrentBranch(model, { apiKey: "test-key" }, ctx, {
      fetch,
      promoteSystemPromptToInstructions: false,
    });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      input: [
        { role: "developer", content: "system" },
        { role: "user", content: [{ type: "input_text", text: "question" }] },
      ],
    });
  });

  it("constructs auth headers, compacts the current chain, and records success", async () => {
    await compactionLifecycle.finishMessage(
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
    await expect(
      compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "ignored" }]),
    ).resolves.toMatchObject({ kind: "previous-response", responseId: "cmp_123" });
  });

  it("retries unsupported previous_response_id with full input and caches the fallback", async () => {
    await compactionLifecycle.finishMessage(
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
    ).resolves.toEqual({ responseId: "cmp_fallback" });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      previous_response_id: "resp_before_compaction",
    });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({ model: model.id, input });

    compactionLifecycle.reset();
    await compactionLifecycle.finishMessage(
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
    ).resolves.toEqual({ responseId: "cmp_cached" });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).toEqual({ model: model.id, input });
  });

  it("promotes a direct-input prompt before the initial compact request", async () => {
    const input = [
      { role: "developer", content: "direct policy" },
      { type: "message", role: "user", content: "question" },
    ];
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ id: "cmp_direct" }), { status: 200 }),
    ) as typeof globalThis.fetch;

    await compactResponseChain(
      model,
      { apiKey: "test-key" },
      {
        input,
        promoteSystemPromptToInstructions: true,
        fetch,
      },
    );

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      instructions: "direct policy",
      input: [{ type: "message", role: "user", content: "question" }],
    });
  });

  it("uses one promoted direct-input payload for continuation and fallback", async () => {
    await compactionLifecycle.finishMessage(assistantResponse("resp_direct"), model);
    const input = [
      { role: "system", content: "direct policy" },
      { type: "message", role: "user", content: "question" },
    ];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "previous_response_id is unsupported" } }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cmp_direct_fallback" }), { status: 200 }),
      ) as typeof globalThis.fetch;

    await compactResponseChain(
      model,
      { apiKey: "test-key" },
      {
        input,
        promoteSystemPromptToInstructions: true,
        fetch,
      },
    );

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      instructions: "direct policy",
      previous_response_id: "resp_direct",
    });
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      model: model.id,
      instructions: "direct policy",
      input: [{ type: "message", role: "user", content: "question" }],
    });
  });

  it("preserves direct input when promotion is explicitly disabled", async () => {
    const input = [
      { role: "developer", content: "direct policy" },
      { type: "message", role: "user", content: "question" },
    ];
    const fetch = vi.fn(
      async () => new Response(JSON.stringify({ id: "cmp_direct_disabled" }), { status: 200 }),
    ) as typeof globalThis.fetch;

    await compactResponseChain(
      model,
      { apiKey: "test-key" },
      {
        input,
        promoteSystemPromptToInstructions: false,
        fetch,
      },
    );

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ model: model.id, input });
  });

  it("uses full input without a chain and preserves response validation errors", async () => {
    const input = [
      { type: "message", role: "user", content: "question" },
      { type: "message", role: "assistant", content: "answer" },
    ];
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cmp_full", usage: { total_tokens: 9 } }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 })) as typeof globalThis.fetch;

    await expect(
      compactResponseChain(model, { apiKey: "test-key" }, { input, fetch }),
    ).resolves.toEqual({ responseId: "cmp_full", usage: { total_tokens: 9 } });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({ model: model.id, input });

    compactionLifecycle.reset();
    await expect(
      compactResponseChain(model, { apiKey: "test-key" }, { input, fetch }),
    ).rejects.toThrow("Server compaction returned no response id.");
  });

  it("leaves lifecycle state unchanged when the request fails", async () => {
    await compactionLifecycle.finishMessage(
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
    expect(compactionLifecycle.capability(model)).toBe("unknown");
    await expect(
      compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "fallback" }]),
    ).resolves.toMatchObject({
      kind: "previous-response",
      responseId: "resp_before_compaction",
    });
  });

  it("uses the last completed restored chain instead of an aborted response", async () => {
    compactionLifecycle.restoreContext(model, [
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

    await compactResponseChain(model, { apiKey: "test" }, { input: [], fetch });

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: model.id,
      previous_response_id: "resp_completed",
    });
  });

  it.each(["clear", "restore", "reset"] as const)(
    "ignores a delayed success after context %s and preserves the fresh chain",
    async (transition) => {
      await compactionLifecycle.finishMessage(assistantResponse("resp_stale"), model);
      const response = deferred<Response>();
      const fetch = vi.fn(() => response.promise) as unknown as typeof globalThis.fetch;
      const compacting = compactResponseChain(model, { apiKey: "test" }, fetch);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

      if (transition === "clear") {
        compactionLifecycle.clearContext();
        await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_clear"), model);
      } else if (transition === "restore") {
        compactionLifecycle.restoreContext(model, [assistantResponse("resp_fresh_restore")]);
      } else {
        compactionLifecycle.reset();
        await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_reset"), model);
      }

      response.resolve(
        new Response(JSON.stringify({ id: `cmp_stale_${transition}` }), { status: 200 }),
      );
      await expect(compacting).resolves.toEqual({ responseId: `cmp_stale_${transition}` });

      expect(compactionLifecycle.capability(model)).toBe("unknown");
      expect(cachedResponsesCapabilitySync(model)).toBe("unknown");
      await expect(
        compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "fallback" }]),
      ).resolves.toMatchObject({
        kind: "previous-response",
        responseId: `resp_fresh_${transition}`,
      });
    },
  );

  it("keeps a provider-scoped unsupported observation across a context clear", async () => {
    await compactionLifecycle.finishMessage(assistantResponse("resp_stale"), model);
    const firstResponse = deferred<Response>();
    const input = [{ type: "message", role: "user", content: "question" }];
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cmp_stale_fallback" }), { status: 200 }),
      ) as unknown as typeof globalThis.fetch;
    const compacting = compactResponseChain(model, { apiKey: "test" }, { input, fetch });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

    compactionLifecycle.clearContext();
    await compactionLifecycle.finishMessage(assistantResponse("resp_fresh"), model);
    firstResponse.resolve(
      new Response(
        JSON.stringify({
          error: {
            message: "previous_response_id is only supported on Responses WebSocket v2",
          },
        }),
        { status: 400 },
      ),
    );

    await expect(compacting).resolves.toEqual({ responseId: "cmp_stale_fallback" });
    expect(cachedPreviousResponseIdCapabilitySync(model)).toBe("unsupported");
    expect(cachedResponsesCapabilitySync(model)).toBe("unknown");
    expect(compactionLifecycle.capability(model)).toBe("unknown");
    expect(compactionLifecycle.legacyHasServerResponseChain(model)).toBe(true);
  });

  it("lets a capability refresh invalidate delayed fallback and success commits", async () => {
    await compactionLifecycle.finishMessage(assistantResponse("resp_stale"), model);
    const firstResponse = deferred<Response>();
    const input = [{ type: "message", role: "user", content: "question" }];
    const fetch = vi
      .fn()
      .mockImplementationOnce(() => firstResponse.promise)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cmp_stale_refresh" }), { status: 200 }),
      ) as unknown as typeof globalThis.fetch;
    const compacting = compactResponseChain(model, { apiKey: "test" }, { input, fetch });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());

    await compactionLifecycle.refreshCapabilities(model);
    await compactionLifecycle.finishMessage(assistantResponse("resp_fresh_refresh"), model);
    firstResponse.resolve(
      new Response(
        JSON.stringify({
          error: {
            message: "previous_response_id is only supported on Responses WebSocket v2",
          },
        }),
        { status: 400 },
      ),
    );

    await expect(compacting).resolves.toEqual({ responseId: "cmp_stale_refresh" });
    expect(compactionLifecycle.capability(model)).toBe("unknown");
    expect(cachedResponsesCapabilitySync(model)).toBe("unknown");
    expect(cachedPreviousResponseIdCapabilitySync(model)).toBe("unknown");
    await expect(
      compactionLifecycle.manualCompactionPlan(model, [{ role: "user", content: "fallback" }]),
    ).resolves.toMatchObject({
      kind: "previous-response",
      responseId: "resp_fresh_refresh",
    });
  });

  it.each(["clear", "restore"] as const)(
    "invalidates a manual plan whose capability lookup resolves after context %s",
    async (transition) => {
      await compactionLifecycle.finishMessage(assistantResponse("resp_stale"), model);
      const lookup = deferred<capabilities.PreviousResponseIdCapability>();
      const lookupSpy = vi
        .spyOn(capabilities, "cachedPreviousResponseIdCapability")
        .mockReturnValueOnce(lookup.promise);
      const planning = compactionLifecycle.manualCompactionPlan(model, [
        { role: "user", content: "fallback" },
      ]);
      await vi.waitFor(() => expect(lookupSpy).toHaveBeenCalledOnce());

      if (transition === "clear") {
        compactionLifecycle.clearContext();
      } else {
        compactionLifecycle.restoreContext(model, [assistantResponse("resp_fresh")]);
      }
      lookup.resolve("unknown");

      await expect(planning).rejects.toThrow(
        "Manual compaction state changed while preparing the request.",
      );
    },
  );

  it("preserves eligibility and missing-input errors", async () => {
    await expect(
      compactResponseChain({ ...model, id: "claude-custom" }, { apiKey: "test" }),
    ).rejects.toThrow("Current model is not an eligible OpenAI Responses GPT model.");
    await expect(compactResponseChain(model, { apiKey: "test" })).rejects.toThrow(
      "No server response chain or conversation input is available yet.",
    );
  });
});
