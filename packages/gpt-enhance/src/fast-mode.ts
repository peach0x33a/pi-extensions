import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { isEligibleGptModelId } from "./metadata.js";

const FAST_STATUS_KEY = "gpt-enhance.fast";
const DEFAULT_PREFERENCES_PATH = join(homedir(), ".pi", "agent", "gpt-enhance-preferences.json");

type JsonRecord = Record<string, unknown>;
type FastModel = Pick<Model<any>, "provider" | "api" | "id" | "baseUrl">;

type PreferenceEntry = {
  provider: string;
  api: string;
  model: string;
  baseUrl: string;
  enabled: boolean;
};

type PreferenceFile = {
  version: 1;
  entries: Record<string, PreferenceEntry>;
};

type StatusContext = {
  model?: unknown;
  hasUI?: boolean;
  ui?: {
    setStatus?: (key: string, text: string | undefined) => void;
    theme?: unknown;
  };
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFastModel(value: unknown): value is FastModel {
  return (
    isRecord(value) &&
    typeof value.provider === "string" &&
    value.api === "openai-responses" &&
    typeof value.id === "string" &&
    isEligibleGptModelId(value.id) &&
    typeof value.baseUrl === "string"
  );
}

function preferencesPath(): string {
  return process.env.PI_GPT_ENHANCE_PREFERENCES_FILE || DEFAULT_PREFERENCES_PATH;
}

function modelKey(model: FastModel): string {
  return JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);
}

function emptyPreferences(): PreferenceFile {
  return { version: 1, entries: {} };
}

function readPreferences(): PreferenceFile {
  try {
    const parsed: unknown = JSON.parse(readFileSync(preferencesPath(), "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      return emptyPreferences();
    }
    return { version: 1, entries: parsed.entries as Record<string, PreferenceEntry> };
  } catch {
    return emptyPreferences();
  }
}

function writePreferences(preferences: PreferenceFile): void {
  const path = preferencesPath();
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(preferences, null, 2)}\n`, "utf8");
  renameSync(temporaryPath, path);
}

export function isFastEnabled(model: unknown): boolean {
  if (!isFastModel(model)) return false;
  return readPreferences().entries[modelKey(model)]?.enabled === true;
}

export function setFast(model: unknown, enabled: boolean): boolean {
  if (!isFastModel(model)) return false;
  const preferences = readPreferences();
  const key = modelKey(model);
  preferences.entries[key] = {
    provider: model.provider,
    api: model.api,
    model: model.id,
    baseUrl: model.baseUrl,
    enabled,
  };
  writePreferences(preferences);
  return enabled;
}

export function toggleFast(model: unknown): boolean {
  return setFast(model, !isFastEnabled(model));
}

export function augmentFastPayload(payload: unknown, model: unknown): unknown {
  if (!isFastEnabled(model) || !isRecord(payload)) return payload;
  return { ...payload, service_tier: "priority" };
}

export function withFastPayload(
  model: FastModel,
  options: SimpleStreamOptions | undefined,
): SimpleStreamOptions | undefined {
  if (!isFastEnabled(model)) return options;
  const originalOnPayload = options?.onPayload;
  return {
    ...options,
    onPayload: async (payload, requestModel) => {
      const processed = (await originalOnPayload?.(payload, requestModel)) ?? payload;
      return augmentFastPayload(processed, model);
    },
  };
}

export function updateFastStatus(ctx: StatusContext | undefined, model = ctx?.model): void {
  if (!ctx || ctx.hasUI === false || typeof ctx.ui?.setStatus !== "function") return;
  if (!isFastEnabled(model)) {
    ctx.ui.setStatus(FAST_STATUS_KEY, undefined);
    return;
  }
  const theme = ctx.ui.theme;
  const themed =
    isRecord(theme) && typeof theme.fg === "function"
      ? (theme.fg as (color: string, text: string) => string)("accent", "FAST")
      : "FAST";
  ctx.ui.setStatus(FAST_STATUS_KEY, themed);
}

export function clearFastStatus(ctx: StatusContext | undefined): void {
  if (!ctx || ctx.hasUI === false || typeof ctx.ui?.setStatus !== "function") return;
  ctx.ui.setStatus(FAST_STATUS_KEY, undefined);
}

export function fastStatusKey(): string {
  return FAST_STATUS_KEY;
}

export type { FastModel };
