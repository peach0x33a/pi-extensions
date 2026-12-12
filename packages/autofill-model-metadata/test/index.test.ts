import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ProviderConfig } from "../types-ext";
import { modelsDev } from "./fixtures";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  loadPiModelsConfig: vi.fn(),
  cacheGet: vi.fn(),
  cacheAge: vi.fn().mockResolvedValue(0),
}));

vi.mock("../config", () => ({
  loadConfig: mocks.loadConfig,
  loadPiModelsConfig: mocks.loadPiModelsConfig,
}));
vi.mock("../cache", async (importOriginal) => {
  const original = await importOriginal<typeof import("../cache")>();
  return {
    ...original,
    ModelsDevCache: class {
      get = mocks.cacheGet;
      getAge = mocks.cacheAge;
    },
  };
});

import autoModelConfig, { validateMappingCoverage } from "../index";

const baseConfig = { mapping: { proxy: { "model-a": "source/source-model" } } };
const basePiModels = {
  providers: {
    proxy: {
      baseUrl: "https://example.com",
      apiKey: "$PROXY_KEY",
      api: "openai-responses",
      models: [{ id: "model-a", name: "User Name", maxTokens: 4096 }],
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadConfig.mockResolvedValue(baseConfig);
  mocks.loadPiModelsConfig.mockResolvedValue(basePiModels);
  mocks.cacheGet.mockResolvedValue(modelsDev());
});

describe("validateMappingCoverage", () => {
  it("requires exact mapping coverage", () => {
    const piModels = { providers: { proxy: { models: ["a", "b"] } } };
    expect(validateMappingCoverage({ proxy: { a: "source/a" } }, piModels)).toEqual([
      "Missing explicit mapping for proxy/b",
    ]);
    expect(validateMappingCoverage({ proxy: { a: "source/a", c: "source/c" } }, piModels)).toEqual([
      "Missing explicit mapping for proxy/b",
      "proxy/c is mapped but absent from models.json",
    ]);
  });

  it("reports mapped providers that failed models.json validation", () => {
    const piModels = {
      providers: {},
      invalidProviders: { proxy: "providers.proxy.models must be an array" },
    };
    expect(validateMappingCoverage({ proxy: { a: "source/a" } }, piModels)).toEqual([
      'Mapped provider "proxy" is invalid in models.json: providers.proxy.models must be an array',
    ]);
  });
});

describe("autoModelConfig", () => {
  it("registers a complete provider and preserves explicit user overrides", async () => {
    const registered: Array<{ name: string; config: ProviderConfig }> = [];
    const pi = fakePi((name, config) => registered.push({ name, config }));

    await autoModelConfig(pi);

    expect(registered).toHaveLength(1);
    expect(registered[0].name).toBe("proxy");
    expect(registered[0].config.models[0]).toMatchObject({
      id: "model-a",
      name: "User Name",
      maxTokens: 4096,
      contextWindow: 128000,
    });
    // No effort reasoning option → all-null map, so Pi only shows [off].
    expect(registered[0].config.models[0].thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });
  });

  it("registers Codex metadata without downloading models.dev data", async () => {
    mocks.loadConfig.mockResolvedValue({
      mapping: { proxy: { "gpt-5.6-sol": "codex/gpt-5.6-sol" } },
    });
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: {
        proxy: {
          baseUrl: "https://example.com/v1",
          apiKey: "$PROXY_KEY",
          api: "openai-responses",
          models: [{ id: "gpt-5.6-sol" }],
        },
      },
    });
    const registered: Array<{ name: string; config: ProviderConfig }> = [];

    await autoModelConfig(fakePi((name, config) => registered.push({ name, config })));

    expect(mocks.cacheGet).not.toHaveBeenCalled();
    expect(registered[0]?.config.models[0]).toMatchObject({
      id: "gpt-5.6-sol",
      contextWindow: 272000,
      maxTokens: 128000,
      thinkingLevelMap: { minimal: "low", max: "max" },
    });
    expect(registered[0]?.config).not.toHaveProperty("streamSimple");
  });

  it("resolves mixed sources with exactly one models.dev acquisition", async () => {
    mocks.loadConfig.mockResolvedValue({
      mapping: {
        proxy: {
          codex: "codex/gpt-5.6-sol",
          first: "source/source-model",
          second: "source/source-model",
        },
      },
    });
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: { proxy: { models: ["codex", "first", "second"] } },
    });
    const registered: Array<{ name: string; config: ProviderConfig }> = [];

    await autoModelConfig(fakePi((name, config) => registered.push({ name, config })));

    expect(mocks.cacheGet).toHaveBeenCalledTimes(1);
    expect(registered).toHaveLength(1);
    expect(registered[0].config.models.map((model) => model.id)).toEqual([
      "codex",
      "first",
      "second",
    ]);
  });

  it("keeps mixed-provider registration atomic when any source is unresolved", async () => {
    mocks.loadConfig.mockResolvedValue({
      mapping: {
        valid: { codex: "codex/gpt-5.6-sol" },
        invalid: { missing: "source/missing" },
      },
    });
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: {
        valid: { models: ["codex"] },
        invalid: { models: ["missing"] },
      },
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerProvider = vi.fn();
    try {
      await autoModelConfig(fakePi(registerProvider));
      expect(mocks.cacheGet).toHaveBeenCalledTimes(1);
      expect(registerProvider).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Registration aborted"));
    } finally {
      warning.mockRestore();
      error.mockRestore();
    }
  });

  it("omits only unresolved models when strict is false", async () => {
    mocks.loadConfig.mockResolvedValue({
      strict: false,
      mapping: {
        valid: { codex: "codex/gpt-5.6-sol" },
        mixed: { good: "codex/gpt-5.6-sol", missing: "source/missing" },
        invalid: { missing: "source/missing" },
      },
    });
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: {
        valid: { models: ["codex"] },
        mixed: { models: ["good", "missing"] },
        invalid: { models: ["missing"] },
      },
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const registerProvider = vi.fn();
    try {
      await autoModelConfig(fakePi(registerProvider));
      const names = registerProvider.mock.calls.map(([name]) => name);
      expect(names).toEqual(["valid", "mixed"]);
      const mixed = registerProvider.mock.calls.find(([name]) => name === "mixed")?.[1];
      expect(mixed.models.map((m: { id: string }) => m.id)).toEqual(["good"]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("mixed/missing"));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("omitted"));
    } finally {
      warning.mockRestore();
      error.mockRestore();
    }
  });

  it("does not write routine output when separate runtimes initialize the extension", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await autoModelConfig(fakePi(vi.fn()));
      await autoModelConfig(fakePi(vi.fn()));

      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("aborts before downloading when mappings are incomplete", async () => {
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: { proxy: { models: ["model-a", "model-b"] } },
    });
    const registerProvider = vi.fn();
    await autoModelConfig(fakePi(registerProvider));
    expect(mocks.cacheGet).not.toHaveBeenCalled();
    expect(registerProvider).not.toHaveBeenCalled();
  });

  it("logs an error when mappings exist but models.json cannot be loaded", async () => {
    mocks.loadPiModelsConfig.mockResolvedValue(null);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const registerProvider = vi.fn();
      await autoModelConfig(fakePi(registerProvider));
      expect(registerProvider).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("models.json could not be loaded"),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("aborts when a mapped provider is invalid in models.json", async () => {
    mocks.loadPiModelsConfig.mockResolvedValue({
      providers: {},
      invalidProviders: { proxy: "providers.proxy.models must be an array" },
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const registerProvider = vi.fn();
      await autoModelConfig(fakePi(registerProvider));
      expect(mocks.cacheGet).not.toHaveBeenCalled();
      expect(registerProvider).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("registers no providers when any explicit source is unresolved", async () => {
    mocks.cacheGet.mockResolvedValue({ source: { id: "source", name: "Source", models: {} } });
    const registerProvider = vi.fn();
    await autoModelConfig(fakePi(registerProvider));
    expect(registerProvider).not.toHaveBeenCalled();
  });
});

function fakePi(registerProvider: ExtensionAPI["registerProvider"]): ExtensionAPI {
  return { registerProvider, unregisterProvider: vi.fn() };
}
