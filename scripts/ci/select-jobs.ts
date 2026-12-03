import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { jobsToRun, mutationTargets } from "./changes.ts";

const changed =
  process.env.GITHUB_EVENT_NAME === "pull_request"
    ? execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean)
    : null;
const jobs = jobsToRun(changed);
const targets = mutationTargets(changed)?.filter((file) => existsSync(file));
const outputs = {
  mutation: jobs.mutation && targets?.length !== 0,
  e2e: jobs.e2e,
  "mutation-targets": targets?.join(",") ?? "",
};
const output = Object.entries(outputs)
  .map(([key, value]) => `${key}=${value}\n`)
  .join("");
console.log(output.trim());
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
