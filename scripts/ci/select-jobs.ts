import { execFileSync } from "node:child_process";
import { appendFileSync, globSync, readFileSync } from "node:fs";
import { importsOf, mutationTargets, runsE2e } from "./changes.ts";

const changed =
  process.env.GITHUB_EVENT_NAME === "pull_request"
    ? execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean)
    : null;
const graph = new Map(
  globSync(["src/**/*.ts", "fakes/**/*.ts", "scripts/ci/*.ts", "scripts/eval/cases*.ts"]).map((file) => [
    file,
    importsOf(file, readFileSync(file, "utf8")),
  ]),
);
const targets = mutationTargets(changed, graph);
const outputs = {
  mutation: targets?.length !== 0,
  e2e: runsE2e(changed),
  "mutation-targets": targets?.join(",") ?? "",
};
const output = Object.entries(outputs)
  .map(([key, value]) => `${key}=${value}\n`)
  .join("");
console.log(output.trim());
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
