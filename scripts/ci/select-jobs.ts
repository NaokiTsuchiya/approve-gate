import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, readFileSync } from "node:fs";
import { importsOf, mutationTargets, runsE2e, runsFormal } from "./changes.ts";

const changed = execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const graph = new Map(
  globSync(["src/**/*.ts", "fakes/**/*.ts", "scripts/ci/*.ts", "scripts/eval/cases*.ts"]).map((file) => [
    file,
    importsOf(file, readFileSync(file, "utf8")),
  ]),
);
const targets = mutationTargets(changed, graph);
const affecting = process.env.GITHUB_EVENT_NAME === "pull_request" ? changed : null;
const outputs = {
  mutation: targets.length !== 0,
  e2e: runsE2e(affecting),
  formal: runsFormal(affecting),
  "mutation-targets": targets.join(","),
};
const output = Object.entries(outputs)
  .map(([key, value]) => `${key}=${value}\n`)
  .join("");
console.log(output.trim());
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
