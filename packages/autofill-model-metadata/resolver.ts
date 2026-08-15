import { ModelsDevCache } from "./cache";
import { resolveCodexSource } from "./codex-adapter";
import { resolveModelsDevSource } from "./models-dev-adapter";
import { LOG_PREFIX } from "./util";
import type { AutoModelConfig, ModelsDevData, ResolvedSource } from "./types";

/** Statically dispatch configured sources while acquiring models.dev at most once. */
export class SourceResolver {
  private modelsDevPromise: Promise<ModelsDevData> | undefined;

  constructor(
    config: Pick<AutoModelConfig, "cacheTTL" | "cachePath" | "proxy"> = {},
    private readonly cache: Pick<ModelsDevCache, "get" | "getAge"> = new ModelsDevCache(config),
  ) {}

  async resolve(source: string): Promise<ResolvedSource | null> {
    const parsed = parseSource(source);
    if (!parsed) return null;

    if (parsed.providerId === "codex") {
      return resolveCodexSource(source, parsed.requestedModelId);
    }

    this.modelsDevPromise ??= this.cache.get();
    return resolveModelsDevSource(
      await this.modelsDevPromise,
      source,
      parsed.providerId,
      parsed.requestedModelId,
    );
  }

  getModelsDevCacheAge(): Promise<number> {
    return this.cache.getAge();
  }
}

function parseSource(source: string): { providerId: string; requestedModelId: string } | null {
  const slashIndex = source.indexOf("/");
  if (slashIndex <= 0 || slashIndex === source.length - 1) {
    console.warn(
      `${LOG_PREFIX} Invalid mapping "${source}" — expected "models.dev-provider/models.dev-model"`,
    );
    return null;
  }
  return {
    providerId: source.slice(0, slashIndex),
    requestedModelId: source.slice(slashIndex + 1),
  };
}
