import fs from "node:fs/promises";
import path from "node:path";
import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from "undici";
import {
  errorMessage,
  expandHome,
  isNonNegativeNumber,
  isPositiveNumber,
  isRecord,
  LOG_PREFIX,
} from "./util";
import type { AutoModelConfig, ModelsDevData, ModelsDevModel } from "./types";

const DEFAULT_CACHE_PATH = "~/.pi/agent/models-dev-cache.json";
const API_URL = "https://models.dev/api.json";
const DEFAULT_TTL_S = 86400;
const DOWNLOAD_TIMEOUT_MS = 30000;

export interface CacheRequestInit {
  method?: string;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  dispatcher?: Dispatcher;
}

export interface CacheResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type CacheFetch = (input: string | URL, init?: CacheRequestInit) => Promise<CacheResponse>;

export interface CacheDependencies {
  fetch?: CacheFetch;
  now?: () => number;
}

export class ModelsDevCache {
  private readonly cachePath: string;
  private readonly ttlMs: number;
  private readonly fetchImpl: CacheFetch;
  private readonly proxyAgent?: Dispatcher;
  private readonly now: () => number;

  constructor(
    config: Pick<AutoModelConfig, "cacheTTL" | "cachePath" | "proxy"> = {},
    dependencies: CacheDependencies = {},
  ) {
    this.cachePath = expandHome(config.cachePath ?? DEFAULT_CACHE_PATH);
    this.ttlMs = (config.cacheTTL ?? DEFAULT_TTL_S) * 1000;
    this.proxyAgent = config.proxy ? new ProxyAgent(config.proxy) : undefined;
    this.fetchImpl = (dependencies.fetch ??
      (config.proxy ? undiciFetch : globalThis.fetch)) as CacheFetch;
    this.now = dependencies.now ?? Date.now;
  }

  async get(): Promise<ModelsDevData> {
    const cached = await this.readFromDisk();
    if (cached && this.isFresh(cached._fetchedAt)) return cached.data;

    try {
      const data = await this.download();
      await this.writeToDisk(data);
      return data;
    } catch (error) {
      if (cached) {
        console.warn(`${LOG_PREFIX} Download failed, using stale cache:`, errorMessage(error));
        return cached.data;
      }
      throw error;
    }
  }

  /** Bypass the TTL: download now and fall back to any stale cache if that fails. */
  async refresh(): Promise<ModelsDevData> {
    try {
      const data = await this.download();
      await this.writeToDisk(data);
      return data;
    } catch (error) {
      const cached = await this.readFromDisk();
      if (cached) {
        console.warn(`${LOG_PREFIX} Refresh failed, using stale cache:`, errorMessage(error));
        return cached.data;
      }
      throw error;
    }
  }

  async download(): Promise<ModelsDevData> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(API_URL, {
        method: "GET",
        signal: controller.signal,
        headers: { Accept: "application/json" },
        ...(this.proxyAgent ? { dispatcher: this.proxyAgent } : {}),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return validateModelsDevData(await response.json());
    } finally {
      clearTimeout(timeout);
    }
  }

  isFresh(fetchedAt?: number): boolean {
    if (typeof fetchedAt !== "number" || fetchedAt <= 0) return false;
    // A timestamp in the future (clock rollback) must not keep the cache fresh forever.
    const age = this.now() - fetchedAt;
    return age >= 0 && age < this.ttlMs;
  }

  async getAge(): Promise<number> {
    const cached = await this.readFromDisk();
    return cached ? Math.floor((this.now() - cached._fetchedAt) / 1000) : -1;
  }

  getCachePath(): string {
    return this.cachePath;
  }

  private async readFromDisk(): Promise<CachedData | null> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.cachePath, "utf-8"));
      if (!isRecord(parsed) || typeof parsed._fetchedAt !== "number") return null;
      return {
        _fetchedAt: parsed._fetchedAt,
        _source: typeof parsed._source === "string" ? parsed._source : API_URL,
        data: validateModelsDevData(parsed.data),
      };
    } catch {
      return null;
    }
  }

  private async writeToDisk(data: ModelsDevData): Promise<void> {
    const cached: CachedData = { _fetchedAt: this.now(), _source: API_URL, data };
    await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
    const temporaryPath = `${this.cachePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await fs.writeFile(temporaryPath, JSON.stringify(cached, null, 2), "utf-8");
      await fs.rename(temporaryPath, this.cachePath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }
}

export function validateModelsDevData(value: unknown): ModelsDevData {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error("models.dev response must be a non-empty provider object");
  }

  const result: ModelsDevData = {};
  for (const [providerId, rawProvider] of Object.entries(value)) {
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) {
      throw new Error(`models.dev provider "${providerId}" is missing a models object`);
    }
    result[providerId] = {
      ...rawProvider,
      id: typeof rawProvider.id === "string" ? rawProvider.id : providerId,
      name: typeof rawProvider.name === "string" ? rawProvider.name : providerId,
      // models.dev also contains image/video models whose schema intentionally
      // differs. Validate the explicitly selected language model in resolver.ts.
      models: rawProvider.models,
    };
  }
  return result;
}

export function validateModelsDevModel(label: string, value: unknown): ModelsDevModel {
  if (!isRecord(value)) throw new Error(`models.dev model "${label}" must be an object`);
  if (typeof value.id !== "string" || !value.id)
    throw new Error(`models.dev model "${label}" has no id`);
  if (typeof value.name !== "string" || !value.name)
    throw new Error(`models.dev model "${label}" has no name`);
  if (typeof value.reasoning !== "boolean")
    throw new Error(`models.dev model "${label}" has invalid reasoning`);
  if (!isRecord(value.modalities) || !Array.isArray(value.modalities.input)) {
    throw new Error(`models.dev model "${label}" has invalid input modalities`);
  }
  if (!value.modalities.input.every((item) => typeof item === "string")) {
    throw new Error(`models.dev model "${label}" has non-string input modalities`);
  }
  if (
    !isRecord(value.limit) ||
    !isPositiveNumber(value.limit.context) ||
    !isPositiveNumber(value.limit.output)
  ) {
    throw new Error(`models.dev model "${label}" has invalid token limits`);
  }
  if (value.cost !== undefined) validateCost(label, value.cost);
  return value as unknown as ModelsDevModel;
}

function validateCost(label: string, value: unknown): void {
  if (!isRecord(value) || !isNonNegativeNumber(value.input) || !isNonNegativeNumber(value.output)) {
    throw new Error(`models.dev model "${label}" has invalid cost`);
  }
  for (const field of ["cache_read", "cache_write"] as const) {
    if (value[field] !== undefined && !isNonNegativeNumber(value[field])) {
      throw new Error(`models.dev model "${label}" has invalid ${field} cost`);
    }
  }
}

interface CachedData {
  _fetchedAt: number;
  _source: string;
  data: ModelsDevData;
}
