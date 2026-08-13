import { rmSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  genericStream: vi.fn(() => ({ stream: true })),
  responsesStream: vi.fn(() => ({ stream: true })),
}));

vi.mock("@earendil-works/pi-ai/compat", () => ({
  streamSimple: mocks.genericStream,
  streamSimpleOpenAIResponses: mocks.responsesStream,
}));

import { compactionLifecycle } from "../src/lifecycle";
import {
  augmentFastPayload,
  isFastEnabled,
  setFast,
  toggleFast,
  updateFastStatus,
} from "../src/fast-mode";
import gptEnhance from "../src/index";
import { streamGptEnhancedResponses } from "../src/stream";

const preferencePath = "/tmp/pi-gpt-enhance-fast-preferences-test.json";
const model = {
  id: "gpt-5.6-sol",
  api: "openai-responses" as const,
  provider: "proxy",
  baseUrl: "https://example.com/v1",
  contextWindow: 272000,
};
const otherModel = { ...model, provider: "other-proxy" };
const context = { systemPrompt: "system", messages: [], tools: [] };

beforeEach(() => {
  vi.stubEnv("PI_GPT_ENHANCE_PREFERENCES_FILE", preferencePath);
  vi.stubEnv("PI_GPT_ENHANCE_CAPABILITIES_FILE", "/tmp/pi-gpt-enhance-fast-capabilities-test.json");
  rmSync(preferencePath, { force: true });
  rmSync("/tmp/pi-gpt-enhance-fast-capabilities-test.json", { force: true });
  mocks.genericStream.mockClear();
  mocks.responsesStream.mockClear();
});

afterEach(() => {
  compactionLifecycle.reset();
  vi.unstubAllEnvs();
});

describe("Fast preferences", () => {
  it("treats missing and invalid preference files as disabled", () => {
    expect(isFastEnabled(model)).toBe(false);
    writeFileSync(preferencePath, "not json", "utf8");
    expect(isFastEnabled(model)).toBe(false);
  });

  it("isolates preferences by provider, api, model, and base URL", () => {
    setFast(model, true);
    expect(isFastEnabled(model)).toBe(true);
    expect(isFastEnabled(otherModel)).toBe(false);
    expect(isFastEnabled({ ...model, baseUrl: "https://other.example.com/v1" })).toBe(false);
    expect(isFastEnabled({ ...model, api: "other-api" })).toBe(false);
    expect(JSON.parse(readFileSync(preferencePath, "utf8"))).toMatchObject({ version: 1 });
  });

  it("persists toggle state", () => {
    expect(toggleFast(model)).toBe(true);
    expect(isFastEnabled(model)).toBe(true);
    expect(toggleFast(model)).toBe(false);
    expect(isFastEnabled(model)).toBe(false);
  });
});

describe("Fast payload", () => {
  it("injects priority when enabled and overwrites a caller value", () => {
    setFast(model, true);
    expect(augmentFastPayload({ model: model.id, service_tier: "default" }, model)).toEqual({
      model: model.id,
      service_tier: "priority",
    });
  });

  it("omits injection while preserving an existing caller value when disabled", () => {
    expect(augmentFastPayload({ model: model.id, service_tier: "flex" }, model)).toEqual({
      model: model.id,
      service_tier: "flex",
    });
  });

  it("works independently when compression is disabled", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_COMPRESSION", "false");
    setFast(model, true);
    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.genericStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [] }, model);
    expect(payload).toMatchObject({ service_tier: "priority" });
    expect(mocks.responsesStream).not.toHaveBeenCalled();
  });

  it("composes priority with compression payload transformation", async () => {
    setFast(model, true);
    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [], store: false }, model);
    expect(payload).toMatchObject({
      service_tier: "priority",
      store: true,
      context_management: [{ type: "compaction", compact_threshold: 244800 }],
    });
  });
});

describe("Fast commands and status", () => {
  it("reports and toggles Fast for the current model", async () => {
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn((name, options) => commands.set(name, options)),
      on: vi.fn(),
    } as never);
    const notify = vi.fn();
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: { notify, setStatus, theme: { fg: vi.fn((_color: string, text: string) => text) } },
    };

    await commands.get("gpt-enhance")?.handler("status", ctx);
    await commands.get("gpt-enhance")?.handler("fast", ctx);

    expect(notify).toHaveBeenNthCalledWith(
      1,
      "gpt-enhance: metadata enabled; server compaction unknown; fast mode off.",
      "info",
    );
    expect(notify).toHaveBeenNthCalledWith(
      2,
      "gpt-enhance: fast mode enabled for proxy/gpt-5.6-sol.",
      "info",
    );
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", "FAST");
  });

  it("refreshes and clears status across session lifecycle events", async () => {
    const handlers = new Map<string, (...args: any[]) => unknown>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn((event, handler) => handlers.set(event, handler)),
    } as never);
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: { setStatus, theme: { fg: vi.fn((_color: string, text: string) => text) } },
      sessionManager: { buildContextEntries: () => [] },
    };
    setFast(model, true);

    await handlers.get("session_start")?.({}, ctx);
    await handlers.get("model_select")?.({ model }, ctx);
    await handlers.get("model_select")?.({ model: { ...model, id: "claude-custom" } }, ctx);
    await handlers.get("session_shutdown")?.({}, ctx);

    expect(setStatus).toHaveBeenNthCalledWith(1, "gpt-enhance.fast", "FAST");
    expect(setStatus).toHaveBeenNthCalledWith(2, "gpt-enhance.fast", "FAST");
    expect(setStatus).toHaveBeenNthCalledWith(3, "gpt-enhance.fast", undefined);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", undefined);
  });

  it("sets themed FAST and clears it for disabled or ineligible models", () => {
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: { setStatus, theme: { fg: vi.fn((_color: string, text: string) => `themed:${text}`) } },
    };

    updateFastStatus(ctx);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", undefined);
    setFast(model, true);
    updateFastStatus(ctx);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", "themed:FAST");
    updateFastStatus(ctx, { ...model, id: "claude-custom" });
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", undefined);
  });

  it("tolerates test contexts without hasUI or setStatus", () => {
    expect(() => updateFastStatus({ model, ui: {} })).not.toThrow();
    expect(() => updateFastStatus({ model })).not.toThrow();
  });
});
