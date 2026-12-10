import { readFileSync } from "node:fs";

export const UNKNOWN_VERSION = "unknown";

export function readVersion(path: string): string {
  try {
    return readFileSync(path, "utf8").trim() || UNKNOWN_VERSION;
  } catch {
    return UNKNOWN_VERSION;
  }
}
