import { describe, expect, it, vi } from "vitest";
import { resolveCodexSource } from "../codex-adapter";

describe("resolveCodexSource", () => {
  it("clones canonical metadata directly and records Codex provenance", () => {
    const resolved = resolveCodexSource("codex/gpt-5.6-sol", "gpt-5.6-sol");
    expect(resolved).toMatchObject({
      metadata: {
        name: "GPT-5.6 Sol",
        contextWindow: 272000,
        maxTokens: 128000,
        thinkingLevelMap: { minimal: "low", max: "max" },
        compat: { supportsStrictMode: true },
      },
      provenance: {
        source: "codex/gpt-5.6-sol",
        catalog: "codex",
        providerId: "codex",
        requestedModelId: "gpt-5.6-sol",
        resolvedModelId: "gpt-5.6-sol",
      },
    });
    expect(resolved?.metadata.cost.tiers).toHaveLength(1);
  });

  it("supports case-insensitive catalog ids", () => {
    expect(resolveCodexSource("codex/GPT-5.6-SOL", "GPT-5.6-SOL")?.provenance.resolvedModelId).toBe(
      "gpt-5.6-sol",
    );
  });

  it("returns null and warns for a missing catalog model", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(resolveCodexSource("codex/missing", "missing")).toBeNull();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('Source provider "codex"'));
    } finally {
      warning.mockRestore();
    }
  });

  it("returns detached arrays, maps, compat, and cost tiers", () => {
    const first = resolveCodexSource("codex/gpt-5.6-sol", "gpt-5.6-sol");
    const second = resolveCodexSource("codex/gpt-5.6-sol", "gpt-5.6-sol");
    if (!first || !second) throw new Error("fixture missing");

    first.metadata.input.pop();
    first.metadata.thinkingLevelMap.max = null;
    (first.metadata.compat as Record<string, boolean>).supportsStrictMode = false;
    first.metadata.cost.tiers![0].input = 0;

    expect(second.metadata.input).toEqual(["text", "image"]);
    expect(second.metadata.thinkingLevelMap.max).toBe("max");
    expect((second.metadata.compat as Record<string, boolean>).supportsStrictMode).toBe(true);
    expect(second.metadata.cost.tiers![0].input).toBe(10);
  });
});
