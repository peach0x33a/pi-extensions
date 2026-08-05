import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigDumper, type ResolutionMap } from "../debug";

describe("ConfigDumper", () => {
  it("writes a redacted diagnostic diff and summary", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "config-dumper-test-"));
    const dumpPath = path.join(directory, "dump.json");
    const resolved: ResolutionMap = new Map([
      ["proxy", new Map([["model", { source: "source/model", filledFields: ["name"] }]])],
    ]);

    try {
      await new ConfigDumper({ enabled: true, dumpPath, diffOnly: true }).dump(
        { providers: { proxy: { models: [] } } },
        { providers: { proxy: { apiKey: "<redacted>", models: [{ id: "model" }] } } },
        resolved,
        42,
      );
      const output = JSON.parse(await fs.readFile(dumpPath, "utf-8"));
      expect(output._modelsDevCacheAge).toBe(42);
      expect(output._summary.totalFilled).toBe(1);
      expect(output._diff.proxy.apiKey).toBe("<redacted>");
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
