import fs from "node:fs/promises";
import path from "node:path";
import { expandHome, isRecord } from "./util";
import type { AutoModelConfig, ModelResolutionResult } from "./types";

export type ResolutionMap = Map<string, Map<string, ModelResolutionResult>>;

/** Write a credential-free diagnostic summary of runtime provider expansion. */
export class ConfigDumper {
  private readonly dumpPath: string;
  private readonly diffOnly: boolean;

  constructor(config: NonNullable<AutoModelConfig["debug"]>) {
    this.dumpPath = expandHome(config.dumpPath ?? "~/.pi/agent/expanded-models.json");
    this.diffOnly = config.diffOnly !== false;
  }

  async dump(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    resolved: ResolutionMap,
    cacheAgeSec: number,
  ): Promise<void> {
    const output: Record<string, unknown> = {
      _generatedAt: new Date().toISOString(),
      _modelsDevCacheAge: cacheAgeSec,
      _summary: summarize(resolved),
    };
    output[this.diffOnly ? "_diff" : "_final"] = this.diffOnly
      ? diffProviders(before, after)
      : after;

    await fs.mkdir(path.dirname(this.dumpPath), { recursive: true });
    await fs.writeFile(this.dumpPath, JSON.stringify(output, null, 2), "utf-8");
  }
}

function diffProviders(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, unknown> {
  const beforeProviders = asRecord(before.providers);
  const afterProviders = asRecord(after.providers);
  const diff: Record<string, unknown> = {};
  for (const [name, provider] of Object.entries(afterProviders)) {
    if (JSON.stringify(beforeProviders[name]) !== JSON.stringify(provider)) diff[name] = provider;
  }
  return diff;
}

function summarize(resolved: ResolutionMap): Record<string, unknown> {
  const providers: Record<string, unknown> = {};
  let totalFilled = 0;
  let totalFailed = 0;
  for (const [providerName, models] of resolved) {
    const filled: string[] = [];
    const failed: string[] = [];
    const details: Record<string, unknown> = {};
    for (const [modelId, result] of models) {
      (result.warning ? failed : filled).push(modelId);
      details[modelId] = result.warning
        ? { source: result.source, warning: result.warning }
        : {
            source: result.source,
            filledFields: result.filledFields,
            overriddenFields: result.overriddenFields ?? [],
          };
    }
    providers[providerName] = {
      filled: filled.length,
      filledModels: filled,
      failed: failed.length,
      failedModels: failed,
      models: details,
    };
    totalFilled += filled.length;
    totalFailed += failed.length;
  }
  return { providersProcessed: Object.keys(providers).length, totalFilled, totalFailed, providers };
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}
