import { execFileSync } from "node:child_process";
import { appendFileSync, globSync } from "node:fs";
import { changedLines, mutationTargets, runsE2e, runsFormal } from "./changes.ts";

const diff = (...options: string[]) =>
  execFileSync("git", ["diff", ...options, "HEAD^1", "HEAD"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const changed = diff("--name-only").split("\n").filter(Boolean);
const targets = mutationTargets(
  changed,
  changedLines(diff("--unified=0", "--no-color", "--no-ext-diff")),
  globSync(["src/**/*.ts", "scripts/ci/*.ts"]),
);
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
