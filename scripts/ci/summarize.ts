import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { type MutationReport, parseLcov, renderCoverage, renderMutation } from "./report.ts";

const kind = process.argv[2];
const source = kind === "coverage" ? "lcov.info" : "reports/mutation/mutation.json";
if (!existsSync(source)) {
  console.log(`${source} がないため要約しません`);
  process.exit(0);
}
const text = readFileSync(source, "utf8");
const markdown =
  kind === "coverage"
    ? renderCoverage(parseLcov(text, process.cwd()))
    : renderMutation(JSON.parse(text) as MutationReport, process.env.MUTATION_TARGETS ?? "");
console.log(markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
const delimiter = `EOF_${randomUUID()}`;
if (process.env.GITHUB_OUTPUT)
  appendFileSync(process.env.GITHUB_OUTPUT, `markdown<<${delimiter}\n${markdown}\n${delimiter}\n`);
