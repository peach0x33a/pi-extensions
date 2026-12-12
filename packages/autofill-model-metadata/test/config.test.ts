import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, loadPiModelsConfig } from "../config";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe("loadConfig", () => {
  it("loads JSONC mappings and options", async () => {
    const agentDir = await tempAgentDir();
    await fs.writeFile(
      path.join(agentDir, "auto-models.jsonc"),
      `{
      // explicit source
      "cacheTTL": 3600,
      "strict": false,
      "cachePath": "~/cache.json",
      "proxy": "socks5://user:pass@127.0.0.1:1080",
      "mapping": { "proxy": { "model-a": "source/source-model" } },
      "debug": { "enabled": true, "dumpPath": "~/dump.json", "diffOnly": false }
    }`,
    );

    await expect(loadConfig({ agentDir })).resolves.toEqual({
      cacheTTL: 3600,
      strict: false,
      cachePath: "~/cache.json",
      proxy: "socks5://user:pass@127.0.0.1:1080",
      mapping: { proxy: { "model-a": "source/source-model" } },
      debug: { enabled: true, dumpPath: "~/dump.json", diffOnly: false },
    });
  });

  it.each([
    [{ mapping: {} }],
    [{ mapping: { proxy: {} } }],
    [{ mapping: { proxy: 1 } }],
    [{ mapping: { proxy: { model: 1 } } }],
    [{ mapping: { proxy: { model: "missing-slash" } } }],
    [{ cacheTTL: -1, mapping: { proxy: { model: "source/model" } } }],
    [{ proxy: 1, mapping: { proxy: { model: "source/model" } } }],
    [{ proxy: "ftp://proxy.example.com:8080", mapping: { proxy: { model: "source/model" } } }],
    [{ proxy: "not a URL", mapping: { proxy: { model: "source/model" } } }],
  ])("rejects malformed config %#", async (content) => {
    const agentDir = await tempAgentDir();
    await fs.writeFile(path.join(agentDir, "auto-models.jsonc"), JSON.stringify(content));
    await expect(loadConfig({ agentDir })).resolves.toBeNull();
  });
});

describe("loadPiModelsConfig", () => {
  it("loads validated provider declarations", async () => {
    const agentDir = await tempAgentDir();
    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          proxy: {
            baseUrl: "https://example.com",
            api: "openai-responses",
            models: ["a", { id: "b", maxTokens: 42 }],
          },
        },
      }),
    );
    const result = await loadPiModelsConfig({ agentDir });
    expect(result?.providers.proxy.models).toEqual(["a", { id: "b", maxTokens: 42 }]);
  });

  it("isolates invalid providers instead of rejecting the whole file", async () => {
    const agentDir = await tempAgentDir();
    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          good: { models: ["a"] },
          noModels: {},
          duplicate: { models: ["a", { id: "a" }] },
          badOverride: { models: [{ id: "a", maxTokens: "4096" }] },
        },
      }),
    );
    const result = await loadPiModelsConfig({ agentDir });
    expect(result?.providers.good.models).toEqual(["a"]);
    expect(result?.providers.noModels.models).toBeUndefined();
    expect(result?.providers.duplicate).toBeUndefined();
    expect(result?.invalidProviders?.duplicate).toContain('duplicate model id "a"');
    expect(result?.invalidProviders?.badOverride).toContain("maxTokens");
  });

  it("rejects invalid user override values on model entries", async () => {
    const agentDir = await tempAgentDir();
    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: { proxy: { models: [{ id: "a", cost: { input: "free" } }] } },
      }),
    );
    const result = await loadPiModelsConfig({ agentDir });
    expect(result?.providers.proxy).toBeUndefined();
    expect(result?.invalidProviders?.proxy).toContain("cost.input");
  });
});

async function tempAgentDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "auto-model-config-test-"));
  temporaryDirectories.push(directory);
  return directory;
}
