import { describe, expect, it, vi } from "vitest";
import { SourceResolver } from "../resolver";
import { modelsDev } from "./fixtures";

describe("SourceResolver", () => {
  it("does not acquire models.dev for Codex-only resolution", async () => {
    const cache = { get: vi.fn(), getAge: vi.fn().mockResolvedValue(-1) };
    const resolver = new SourceResolver({}, cache);

    const resolved = await resolver.resolve("codex/gpt-5.6-sol");

    expect(resolved?.provenance.catalog).toBe("codex");
    expect(cache.get).not.toHaveBeenCalled();
  });

  it("memoizes one models.dev acquisition across mixed and repeated sources", async () => {
    const cache = {
      get: vi.fn().mockResolvedValue(modelsDev()),
      getAge: vi.fn().mockResolvedValue(0),
    };
    const resolver = new SourceResolver({}, cache);

    await resolver.resolve("codex/gpt-5.6-sol");
    await resolver.resolve("source/source-model");
    await resolver.resolve("source/source-model");

    expect(cache.get).toHaveBeenCalledTimes(1);
  });

  it("preserves the exact configured source string", async () => {
    const cache = {
      get: vi.fn().mockResolvedValue(modelsDev("Model-X")),
      getAge: vi.fn().mockResolvedValue(0),
    };
    const resolver = new SourceResolver({}, cache);

    expect((await resolver.resolve("source/model-x"))?.provenance).toMatchObject({
      source: "source/model-x",
      requestedModelId: "model-x",
      resolvedModelId: "Model-X",
    });
  });

  it("rejects malformed source paths before acquisition", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cache = { get: vi.fn(), getAge: vi.fn().mockResolvedValue(-1) };
    try {
      expect(await new SourceResolver({}, cache).resolve("missing-slash")).toBeNull();
      expect(cache.get).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("Invalid mapping"));
    } finally {
      warning.mockRestore();
    }
  });

  it("refreshes a stale catalog once and retries when a source is missing", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cache = {
      get: vi.fn().mockResolvedValue(modelsDev("old-model")),
      getAge: vi.fn().mockResolvedValue(0),
      refresh: vi.fn().mockResolvedValue(modelsDev("new-model")),
    };
    try {
      const resolver = new SourceResolver({}, cache);
      expect((await resolver.resolve("source/new-model"))?.provenance.resolvedModelId).toBe(
        "new-model",
      );
      expect(cache.refresh).toHaveBeenCalledTimes(1);
      expect(await resolver.resolve("source/absent-model")).toBeNull();
      expect(cache.refresh).toHaveBeenCalledTimes(1);
    } finally {
      warning.mockRestore();
    }
  });

  it("does not refresh when every source resolves", async () => {
    const cache = {
      get: vi.fn().mockResolvedValue(modelsDev("Model-X")),
      getAge: vi.fn().mockResolvedValue(0),
      refresh: vi.fn(),
    };
    await new SourceResolver({}, cache).resolve("source/model-x");
    expect(cache.refresh).not.toHaveBeenCalled();
  });
});
