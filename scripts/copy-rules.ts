import { cpSync } from "node:fs";

cpSync("rules", "dist/rules", { recursive: true });
