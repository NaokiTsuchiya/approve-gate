import { cpSync } from "node:fs";

cpSync("rules", "dist/function/rules", { recursive: true });
