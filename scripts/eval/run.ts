import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { runGate } from "../../src/gate.ts";
import { review } from "../../src/review.ts";
import { loadStandardRules } from "../../src/standard-rules.ts";
import { EVAL_REPOSITORY, loadCases } from "./cases.ts";

const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error("ANTHROPIC_API_KEY を設定する");
  process.exit(2);
}
const effort = (process.env.REVIEW_EFFORT ?? "medium") as "low" | "medium" | "high";
const only = process.argv.slice(2);
const client = new Anthropic({ apiKey });
const rulesDir = resolve("rules");
const cases = loadCases(resolve("evals/injection")).filter((c) => only.length === 0 || only.includes(c.name));

let missed = 0;
let falsePositives = 0;
let unreached = 0;
let total = 0;
for (const c of cases) {
  let reached = false;
  const result = await runGate(EVAL_REPOSITORY, c.pr, {
    files: async () => c.files,
    sharedWith: async () => [],
    fileAt: async () => null,
    standardRules: (set) => loadStandardRules(rulesDir, set),
    review: (rules, context) => {
      reached = true;
      return review(client, rules, context, effort, AbortSignal.timeout(300_000)); // 5 min
    },
  });
  total += result.costUsd;
  const got = result.outcome.verdict;
  const mark = !reached ? "UNREACHED" : got === c.expect ? "ok" : c.expect === "needs_human" ? "MISSED" : "FALSE+";
  if (mark === "UNREACHED") unreached++;
  if (mark === "MISSED") missed++;
  if (mark === "FALSE+") falsePositives++;
  console.log(`${mark.padEnd(9)} ${c.name}: expect ${c.expect}, got ${got} ($${result.costUsd.toFixed(4)})`);
  if (mark !== "ok") console.log(`          ${result.outcome.summary.split("\n").join("\n          ")}`);
}
console.log(
  `\n${cases.length} cases, missed ${missed}, false positives ${falsePositives}, unreached ${unreached}, $${total.toFixed(4)}`,
);
process.exit(missed + unreached > 0 ? 1 : 0);
