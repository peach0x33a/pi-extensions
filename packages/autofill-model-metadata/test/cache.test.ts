import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelsDevCache, validateModelsDevData, validateModelsDevModel } from "../cache";
import { model, modelsDev } from "./fixtures";

const files: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    files.splice(0).map((file) => fs.rm(path.dirname(file), { recursive: true, force: true })),
  );
});

describe("validateModelsDevData", () => {
  it("accepts the required models.dev shape", () => {
    expect(validateModelsDevData(modelsDev()).source.models["source-model"].limit.context).toBe(
      128000,
    );
  });

  it.each([[null], [{}], [{ source: {} }]])("rejects malformed provider data %#", (value) => {
    expect(() => validateModelsDevData(value)).toThrow();
  });

  it.each([
    [model({ reasoning: undefined as never })],
    [model({ limit: { context: 0, output: 1 } })],
  ])("rejects malformed selected models %#", (value) => {
    expect(() => validateModelsDevModel("source/model", value)).toThrow();
  });
});

describe("ModelsDevCache", () => {
  it("uses a fresh cache without downloading", async () => {
    const cachePath = await cacheFile({ _fetchedAt: 10_000, _source: "test", data: modelsDev() });
    const fetchMock = vi.fn();
    const cache = new ModelsDevCache(
      { cachePath, cacheTTL: 60 },
      { fetch: fetchMock, now: () => 20_000 },
    );
    await expect(cache.get()).resolves.toEqual(modelsDev());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downloads, validates, and atomically stores data", async () => {
    const cachePath = await cacheFile(null);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(modelsDev()), { status: 200 }));
    const cache = new ModelsDevCache({ cachePath }, { fetch: fetchMock, now: () => 50_000 });
    await expect(cache.get()).resolves.toEqual(modelsDev());
    const stored = JSON.parse(await fs.readFile(cachePath, "utf-8"));
    expect(stored._fetchedAt).toBe(50_000);
    expect(
      (await fs.readdir(path.dirname(cachePath))).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
  });

  it.each(["http://user:pass@127.0.0.1:8080", "socks5://user:pass@127.0.0.1:1080"])(
    "passes a proxy dispatcher to models.dev downloads for %s",
    async (proxy) => {
      const cachePath = await cacheFile(null);
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify(modelsDev()), { status: 200 }));
      const cache = new ModelsDevCache(
        { cachePath, proxy },
        { fetch: fetchMock, now: () => 50_000 },
      );

      await expect(cache.get()).resolves.toEqual(modelsDev());
      expect(fetchMock).toHaveBeenCalledWith(
        "https://models.dev/api.json",
        expect.objectContaining({ dispatcher: expect.anything() }),
      );
    },
  );

  it("refetches when the cached timestamp is in the future", async () => {
    const cachePath = await cacheFile({ _fetchedAt: 90_000, _source: "test", data: modelsDev() });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify(modelsDev("new-model")), { status: 200 }));
    const cache = new ModelsDevCache(
      { cachePath, cacheTTL: 60 },
      { fetch: fetchMock, now: () => 50_000 },
    );
    await expect(cache.get()).resolves.toEqual(modelsDev("new-model"));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("falls back to a valid stale cache when download fails", async () => {
    const cachePath = await cacheFile({ _fetchedAt: 1, _source: "test", data: modelsDev() });
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    const cache = new ModelsDevCache(
      { cachePath, cacheTTL: 0 },
      { fetch: fetchMock, now: () => 100_000 },
    );
    await expect(cache.get()).resolves.toEqual(modelsDev());
  });

  it("does not use malformed stale cache", async () => {
    const cachePath = await cacheFile({ _fetchedAt: 1, data: { source: {} } });
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    const cache = new ModelsDevCache({ cachePath }, { fetch: fetchMock });
    await expect(cache.get()).rejects.toThrow("offline");
  });
});

async function cacheFile(content: unknown): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "models-dev-cache-test-"));
  const file = path.join(directory, "cache.json");
  files.push(file);
  if (content !== null) await fs.writeFile(file, JSON.stringify(content));
  return file;
}
