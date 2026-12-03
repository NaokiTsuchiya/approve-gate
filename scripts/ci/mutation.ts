import { spawnSync } from "node:child_process";

const targets = process.env.MUTATION_TARGETS ?? "";
const args = ["exec", "stryker", "run", ...(targets === "" ? [] : ["--mutate", targets])];
console.log(`pnpm ${args.join(" ")}`);
const { status } = spawnSync("pnpm", args, { stdio: "inherit" });
process.exit(status ?? 1);
