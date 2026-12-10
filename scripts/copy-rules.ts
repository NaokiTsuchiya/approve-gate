import { cpSync, writeFileSync } from "node:fs";

cpSync("rules", "dist/function/rules", { recursive: true });
writeFileSync("dist/function/version", `${process.env.VERSION ?? "dev"}\n`);
