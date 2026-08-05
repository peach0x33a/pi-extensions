import path from "node:path";
import os from "node:os";

export const LOG_PREFIX = "[pi-autofill-model-metadata]";

export function expandHome(filePath: string): string {
  return filePath === "~"
    ? os.homedir()
    : filePath.startsWith("~/")
      ? path.join(os.homedir(), filePath.slice(2))
      : filePath;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
