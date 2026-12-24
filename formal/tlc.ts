import { join } from "node:path";

export const CACHE = join(import.meta.dirname, ".cache");
export const JAR = join(CACHE, "tla2tools.jar");
