import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { jobsToRun } from "./changes.ts";

const changed =
  process.env.GITHUB_EVENT_NAME === "pull_request"
    ? execFileSync("git", ["diff", "--name-only", "HEAD^1", "HEAD"], { encoding: "utf8" }).split("\n").filter(Boolean)
    : null;
const jobs = jobsToRun(changed);
const output = Object.entries(jobs)
  .map(([job, run]) => `${job}=${run}\n`)
  .join("");
console.log(output.trim());
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
