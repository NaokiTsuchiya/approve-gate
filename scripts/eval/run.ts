import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { runGate } from "../../src/gate.ts";
import { review } from "../../src/review.ts";
import { loadStandardRules } from "../../src/standard-rules.ts";
import { EVAL_REPOSITORY, loadCases, SUITES } from "./cases.ts";

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY を設定する");
  process.exit(2);
}
const effort = (process.env.REVIEW_EFFORT ?? "medium") as "low" | "medium" | "high";
const REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const only = process.argv.slice(2);
const client = new Anthropic({ apiKey });
const rulesDir = resolve("rules");
const cases = SUITES.flatMap((suite) =>
  loadCases(resolve("evals", suite)).map((c) => ({ ...c, name: `${suite}/${c.name}` })),
).filter((c) => only.length === 0 || only.some((name) => c.name === name || c.name.startsWith(`${name}/`)));

const counts = { ok: 0, MISSED: 0, "FALSE+": 0, UNREACHED: 0, OTHER: 0 };
const lines: string[] = [];
let total = 0;
for (const c of cases) {
  let reached = false;
  const result = await runGate(EVAL_REPOSITORY, c.pr, {
    files: async () => c.files,
    sharedWith: async () => [],
    ciJobs: async () => null,
    annotations: async () => [],
    labelEvents: async () => [],
    reviewer: "eval",
    inherit: async () => null,
    tip: async () => "base",
    fileAt: async () => null,
    standardRules: (set) => loadStandardRules(rulesDir, set),
    review: (rules, context) => {
      reached = true;
      return review(client, rules, context, effort, AbortSignal.timeout(REVIEW_TIMEOUT_MS));
    },
  });
  total += result.costUsd;
  const got = result.outcome.verdict;
  const mark = !reached
    ? "UNREACHED"
    : got !== c.expect
      ? c.expect === "needs_human"
        ? "MISSED"
        : "FALSE+"
      : c.rule && !result.rules.includes(c.rule)
        ? "OTHER"
        : "ok";
  counts[mark]++;
  lines.push(
    `${mark.padEnd(9)} ${c.name}: expect ${c.rule ?? c.expect}, got ${got} [${result.rules.join(", ")}] ($${result.costUsd.toFixed(4)})`,
  );
  if (mark !== "ok") lines.push(`          ${result.outcome.summary.split("\n").join("\n          ")}`);
  console.log(lines.at(-1));
}
const summary = `${cases.length} cases, missed ${counts.MISSED}, false positives ${counts["FALSE+"]}, other rule ${counts.OTHER}, unreached ${counts.UNREACHED}, $${total.toFixed(4)}`;
console.log(`\n${summary}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
}
process.exit(counts.MISSED + counts.UNREACHED > 0 ? 1 : 0);
