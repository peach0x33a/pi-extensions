import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  compressionStatusKey,
  fastStatusKey,
  isFastEnabled,
  setFast,
  toggleFast,
  updateCompressionStatus,
  updateFastStatus,
} from "../src/fast-mode";
import gptEnhance from "../src/index";
import { streamGptEnhancedResponses } from "../src/stream";

const testDirectory = mkdtempSync(join(tmpdir(), "pi-gpt-enhance-fast-"));
const preferencePath = join(testDirectory, "preferences.json");
const capabilityPath = join(testDirectory, "capabilities.json");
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
  vi.stubEnv("HOME", testDirectory);
  vi.stubEnv("PI_GPT_ENHANCE_PREFERENCES_FILE", preferencePath);
  vi.stubEnv("PI_GPT_ENHANCE_CAPABILITIES_FILE", capabilityPath);
  rmSync(preferencePath, { force: true });
  rmSync(`${preferencePath}.lock`, { force: true, recursive: true });
  rmSync(capabilityPath, { force: true });
  mocks.genericStream.mockClear();
  mocks.responsesStream.mockClear();
});

afterEach(() => {
  compactionLifecycle.reset();
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(testDirectory, { force: true, recursive: true });
});

describe("Fast preferences", () => {
  it("treats missing and invalid preference files as disabled", () => {
    expect(isFastEnabled(model)).toBe(false);
    writeFileSync(preferencePath, "not json", "utf8");
    expect(isFastEnabled(model)).toBe(false);
  });

  it("isolates preferences by provider, api, model, and base URL", async () => {
    await setFast(model, true);
    expect(isFastEnabled(model)).toBe(true);
    expect(isFastEnabled(otherModel)).toBe(false);
    expect(isFastEnabled({ ...model, baseUrl: "https://other.example.com/v1" })).toBe(false);
    expect(isFastEnabled({ ...model, api: "other-api" })).toBe(false);
    expect(JSON.parse(readFileSync(preferencePath, "utf8"))).toMatchObject({ version: 1 });
  });

  it("persists toggle state", async () => {
    await expect(toggleFast(model)).resolves.toBe("priority");
    expect(isFastEnabled(model)).toBe(true);
    await expect(toggleFast(model)).resolves.toBe("ultrafast");
    expect(isFastEnabled(model)).toBe(true);
    await expect(toggleFast(model)).resolves.toBe("off");
    expect(isFastEnabled(model)).toBe(false);
  });

  it("cycles back to off when the model lacks the ultrafast tier", async () => {
    const legacyModel = { ...model, id: "gpt-5.2" };
    await expect(toggleFast(legacyModel)).resolves.toBe("priority");
    await expect(toggleFast(legacyModel)).resolves.toBe("off");
  });

  it("keeps a written ultrafast preference across setFast calls", async () => {
    await toggleFast(model);
    await toggleFast(model);
    await setFast(model, false);
    await setFast(model, true);
    expect(augmentFastPayload({ model: model.id }, model)).toEqual({
      model: model.id,
      service_tier: "ultrafast",
    });
  });

  it("downgrades a stale ultrafast preference on models without the tier", async () => {
    const legacyModel = { ...model, id: "gpt-5.2" };
    const entries = {
      [JSON.stringify([
        legacyModel.provider,
        legacyModel.api,
        legacyModel.id,
        legacyModel.baseUrl,
      ])]: {
        provider: legacyModel.provider,
        api: legacyModel.api,
        model: legacyModel.id,
        baseUrl: legacyModel.baseUrl,
        enabled: true,
        tier: "ultrafast",
      },
    };
    writeFileSync(preferencePath, JSON.stringify({ version: 1, entries }), "utf8");

    expect(augmentFastPayload({ model: legacyModel.id }, legacyModel)).toEqual({
      model: legacyModel.id,
      service_tier: "priority",
    });
    await expect(toggleFast(legacyModel)).resolves.toBe("off");
  });

  it("recovers a stale lock left by a crashed process", async () => {
    mkdirSync(`${preferencePath}.lock`);
    const stale = new Date(Date.now() - 10_000);
    await utimes(`${preferencePath}.lock`, stale, stale);

    await expect(setFast(model, true)).resolves.toBe(true);
    expect(isFastEnabled(model)).toBe(true);
  });

  it("preserves updates from concurrent Pi processes", async () => {
    const script = `
      import { setFast } from ${JSON.stringify(new URL("../src/fast-mode.ts", import.meta.url).href)};
      console.log("READY");
      await setFast(JSON.parse(process.env.PI_GPT_ENHANCE_TEST_MODEL), true);
    `;
    const runWriter = (candidate: typeof model) => {
      const child = spawn("bun", ["--eval", script], {
        env: {
          ...process.env,
          PI_GPT_ENHANCE_PREFERENCES_FILE: preferencePath,
          PI_GPT_ENHANCE_TEST_MODEL: JSON.stringify(candidate),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let readySettled = false;
      let completedSettled = false;
      let stderr = "";
      let markReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let markCompleted!: () => void;
      let rejectCompleted!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        markReady = resolve;
        rejectReady = reject;
      });
      const completed = new Promise<void>((resolve, reject) => {
        markCompleted = resolve;
        rejectCompleted = reject;
      });
      const fail = (error: Error) => {
        if (!readySettled) {
          readySettled = true;
          rejectReady(error);
        }
        if (!completedSettled) {
          completedSettled = true;
          rejectCompleted(error);
        }
      };
      const deadline = setTimeout(() => {
        fail(new Error(`Writer timed out: ${stderr}`));
        child.kill("SIGKILL");
      }, 5_000);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (!readySettled && String(chunk).includes("READY")) {
          readySettled = true;
          markReady();
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.on("error", fail);
      child.on("close", (code) => {
        clearTimeout(deadline);
        if (code === 0 && readySettled) {
          if (!completedSettled) {
            completedSettled = true;
            markCompleted();
          }
        } else {
          fail(new Error(`Writer exited ${code} before completion: ${stderr}`));
        }
      });
      void completed.catch(() => undefined);
      return {
        ready,
        completed,
        kill: () => child.kill("SIGKILL"),
      };
    };

    const release = await lockfile.lock(preferencePath, { realpath: false });
    const writers: Array<ReturnType<typeof runWriter>> = [];
    let readinessError: unknown;
    try {
      writers.push(runWriter(model), runWriter(otherModel));
      await Promise.all(writers.map((writer) => writer.ready));
    } catch (error) {
      readinessError = error;
      for (const writer of writers) writer.kill();
    } finally {
      await release();
    }
    const completions = await Promise.allSettled(writers.map((writer) => writer.completed));
    if (readinessError) throw readinessError;
    const failed = completions.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;

    expect(isFastEnabled(model)).toBe(true);
    expect(isFastEnabled(otherModel)).toBe(true);
  });
});

describe("Fast payload", () => {
  it("injects priority when enabled and overwrites a caller value", async () => {
    await setFast(model, true);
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
    await setFast(model, true);
    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.genericStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [] }, model);
    expect(payload).toMatchObject({ service_tier: "priority" });
    expect(mocks.responsesStream).not.toHaveBeenCalled();
  });

  it("composes priority with compression payload transformation", async () => {
    await setFast(model, true);
    streamGptEnhancedResponses(model, context, { apiKey: "test" });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [], store: false }, model);
    expect(payload).toMatchObject({
      service_tier: "priority",
      store: true,
      context_management: [{ type: "compaction", compact_threshold: 244800 }],
    });
  });

  it("lets the final provider hook observe and override priority", async () => {
    await setFast(model, true);
    const onPayload = vi.fn((payload: unknown) => ({
      ...(payload as Record<string, unknown>),
      service_tier: "default",
    }));
    streamGptEnhancedResponses(model, context, { apiKey: "test", onPayload });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [], store: false }, model);

    expect(onPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        service_tier: "priority",
        store: true,
        context_management: [{ type: "compaction", compact_threshold: 244800 }],
      }),
      model,
    );
    expect(payload).toMatchObject({
      service_tier: "default",
      store: true,
      context_management: [{ type: "compaction", compact_threshold: 244800 }],
    });
  });

  it("preserves final-hook changes when falling back without compression", async () => {
    await setFast(model, true);
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 400 : 200 });
    }) as typeof globalThis.fetch;
    streamGptEnhancedResponses(model, context, {
      apiKey: "test",
      fetch,
      onPayload: async (payload) => ({
        ...(payload as Record<string, unknown>),
        service_tier: "default",
      }),
    });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [], store: false }, model);
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(bodies[0]).toMatchObject({
      service_tier: "default",
      store: true,
      context_management: [{ type: "compaction", compact_threshold: 244800 }],
    });
    expect(bodies[1]).toEqual({
      model: model.id,
      input: [],
      store: false,
      service_tier: "default",
    });
  });

  it("preserves in-place final-hook changes when falling back", async () => {
    await setFast(model, true);
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 400 : 200 });
    }) as typeof globalThis.fetch;
    const onPayload = vi.fn((payload: unknown) => {
      const mutable = payload as Record<string, unknown>;
      mutable.input = [{ role: "user", content: "sanitized" }];
      mutable.store = false;
    });
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch, onPayload });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      { model: model.id, input: [{ role: "user", content: "secret" }], store: false },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(bodies[1]).toEqual({
      model: model.id,
      input: [{ role: "user", content: "sanitized" }],
      service_tier: "priority",
      store: false,
    });
  });

  it("runs the final hook after building the uncompressed fallback", async () => {
    await setFast(model, true);
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 400 : 200 });
    }) as typeof globalThis.fetch;
    const onPayload = vi.fn((payload: unknown) => {
      const mutable = payload as Record<string, unknown>;
      if (Array.isArray(mutable.context_management)) {
        mutable.context_management = [{ type: "compaction", compact_threshold: 1 }];
        mutable.store = false;
      }
    });
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch, onPayload });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload(
      {
        model: model.id,
        input: [],
        store: true,
        context_management: [{ type: "compaction", compact_threshold: 99 }],
      },
      model,
    );
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(bodies[0]).toMatchObject({
      store: false,
      context_management: [{ type: "compaction", compact_threshold: 1 }],
    });
    expect(bodies[1]).toEqual({
      model: model.id,
      input: [],
      service_tier: "priority",
      store: true,
    });
  });

  it("preserves a replacement object's decisions when falling back", async () => {
    await setFast(model, true);
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("{}", { status: bodies.length === 1 ? 400 : 200 });
    }) as typeof globalThis.fetch;
    const onPayload = vi.fn((payload: unknown) => ({
      model: model.id,
      input: [{ role: "user", content: "replacement" }],
      service_tier: "default",
      store: false,
      context_management: (payload as Record<string, unknown>).context_management,
      custom: "kept",
    }));
    streamGptEnhancedResponses(model, context, { apiKey: "test", fetch, onPayload });
    const options = mocks.responsesStream.mock.calls[0]?.[2];
    const payload = await options.onPayload({ model: model.id, input: [], store: false }, model);
    await options.fetch("https://example.com/v1/responses", {
      method: "POST",
      body: JSON.stringify(payload),
    });

    expect(onPayload).toHaveBeenCalledTimes(2);
    expect(bodies[1]).toEqual({
      model: model.id,
      input: [{ role: "user", content: "replacement" }],
      service_tier: "default",
      store: false,
      custom: "kept",
    });
  });

  it("preserves an object replacement from the final provider hook exactly", async () => {
    await setFast(model, true);
    const replacement = { model: model.id, input: [], service_tier: "default" };
    streamGptEnhancedResponses(model, context, {
      apiKey: "test",
      onPayload: async () => replacement,
    });
    const options = mocks.responsesStream.mock.calls[0]?.[2];

    await expect(
      options.onPayload({ model: model.id, input: [], store: false }, model),
    ).resolves.toBe(replacement);
  });

  it("preserves explicit null replacements from the final provider hook", async () => {
    await setFast(model, true);
    streamGptEnhancedResponses(model, context, {
      apiKey: "test",
      onPayload: async () => null,
    });
    const options = mocks.responsesStream.mock.calls[0]?.[2];

    await expect(
      options.onPayload({ model: model.id, input: [], store: false }, model),
    ).resolves.toBeNull();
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
      [
        "gpt-enhance",
        "  model           proxy/gpt-5.6-sol",
        "  server compact  not probed",
        "  fast mode       off",
        "  instructions    on",
        "  apply_patch     off",
        "  status bar      on",
      ].join("\n"),
      "info",
    );
    expect(notify).toHaveBeenNthCalledWith(
      2,
      ["gpt-enhance / fast", "  model  proxy/gpt-5.6-sol", "  state  on (priority)"].join("\n"),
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
    await setFast(model, true);

    await handlers.get("session_start")?.({}, ctx);
    await handlers.get("model_select")?.({ model }, ctx);
    await handlers.get("model_select")?.({ model: { ...model, id: "claude-custom" } }, ctx);
    await handlers.get("session_shutdown")?.({}, ctx);

    expect(setStatus.mock.calls.filter(([key]) => key === fastStatusKey())).toEqual([
      [fastStatusKey(), "FAST"],
      [fastStatusKey(), "FAST"],
      [fastStatusKey(), undefined],
      [fastStatusKey(), undefined],
    ]);
    expect(setStatus.mock.calls.filter(([key]) => key === compressionStatusKey())).toEqual([
      [compressionStatusKey(), "COMPACT:?"],
      [compressionStatusKey(), "COMPACT:?"],
      [compressionStatusKey(), undefined],
      [compressionStatusKey(), undefined],
    ]);
  });

  it("renders every server compression state with semantic theme colors", () => {
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: {
        setStatus,
        theme: { fg: vi.fn((color: string, text: string) => `${color}:${text}`) },
      },
    };
    const visible = { statusBar: true, compression: true, eligible: true };

    updateCompressionStatus(ctx, "unknown", visible);
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), "warning:COMPACT:?");
    updateCompressionStatus(ctx, "supported", visible);
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), "success:COMPACT:ON");
    updateCompressionStatus(ctx, "unsupported", visible);
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), "warning:COMPACT:OFF");
    updateCompressionStatus(ctx, "supported", { ...visible, compression: false });
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), "dim:COMPACT:OFF");
    updateCompressionStatus(ctx, "supported", { ...visible, statusBar: false });
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), undefined);
    updateCompressionStatus(ctx, "supported", { ...visible, eligible: false });
    expect(setStatus).toHaveBeenLastCalledWith(compressionStatusKey(), undefined);
  });

  it("clears both status entries when statusBar is disabled", async () => {
    vi.stubEnv("PI_GPT_ENHANCE_STATUS_BAR", "false");
    const handlers = new Map<string, (...args: any[]) => unknown>();
    await gptEnhance({
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn((event, handler) => handlers.set(event, handler)),
    } as never);
    await setFast(model, true);
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: { setStatus, theme: { fg: vi.fn((_color: string, text: string) => text) } },
      sessionManager: { buildContextEntries: () => [] },
    };

    await handlers.get("session_start")?.({}, ctx);

    expect(setStatus.mock.calls).toContainEqual([compressionStatusKey(), undefined]);
    expect(setStatus.mock.calls).toContainEqual([fastStatusKey(), undefined]);
  });

  it("sets themed FAST and ULTRAFAST and clears them for disabled or ineligible models", async () => {
    const setStatus = vi.fn();
    const ctx = {
      model,
      hasUI: true,
      ui: { setStatus, theme: { fg: vi.fn((_color: string, text: string) => `themed:${text}`) } },
    };

    updateFastStatus(ctx);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", undefined);
    await setFast(model, true);
    updateFastStatus(ctx);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", "themed:FAST");
    await toggleFast(model);
    updateFastStatus(ctx);
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", "themed:ULTRAFAST");
    updateFastStatus(ctx, { ...model, id: "claude-custom" });
    expect(setStatus).toHaveBeenLastCalledWith("gpt-enhance.fast", undefined);
  });

  it("tolerates test contexts without hasUI or setStatus", () => {
    expect(() => updateFastStatus({ model, ui: {} })).not.toThrow();
    expect(() => updateFastStatus({ model })).not.toThrow();
    expect(() =>
      updateCompressionStatus({ model, ui: {} }, "unknown", {
        statusBar: true,
        compression: true,
        eligible: true,
      }),
    ).not.toThrow();
  });
});
