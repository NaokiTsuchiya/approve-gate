import { matchesGlob } from "node:path";
import { z } from "zod";
import { type CiJob, defineChecker } from "./checker.ts";

const MAX_REASONS = 10;
const MAX_REASON_LENGTH = 200;

const Params = z.object({
  workflow: z.string().min(1),
  jobs: z.array(z.string().min(1)).min(1),
  title: z.string().min(1),
});

export type CiParams = z.infer<typeof Params>;

const Result = z.object({
  version: z.literal(1),
  hasChanges: z.boolean(),
  risk: z.enum(["LOW", "HIGH"]),
  reasons: z.array(z.string()),
});

function parseResult(message: string): z.infer<typeof Result> | null {
  try {
    return Result.safeParse(JSON.parse(message)).data ?? null;
  } catch {
    return null;
  }
}

function listed(reasons: string[]): string {
  if (reasons.length === 0) return "";
  const shown = reasons.slice(0, MAX_REASONS).map((r) => r.replace(/\s+/g, " ").slice(0, MAX_REASON_LENGTH));
  const rest = reasons.length > MAX_REASONS ? `、ほか ${reasons.length - MAX_REASONS} 件` : "";
  return `: ${shown.join("、")}${rest}`;
}

export function reports({ jobs }: Pick<CiParams, "jobs">, job: Pick<CiJob, "name" | "conclusion">): boolean {
  return job.conclusion !== "skipped" && jobs.some((glob) => matchesGlob(job.name, glob));
}

function problem(job: CiJob, title: string): string | null {
  if (job.conclusion !== "success") return `${job.name} が成功していない（${job.conclusion}）`;
  const [only, ...others] = job.results.filter((result) => result.title === title);
  if (!only) return `${job.name} が結果（${title}）を出していない`;
  if (others.length > 0) return `${job.name} の結果（${title}）が 2 件以上あり、どれが正しいか分からない`;
  const result = parseResult(only.message);
  if (result === null) return `${job.name} の結果（${title}）を読めない`;
  if (result.hasChanges) return `${job.name} に差分がある（リスク ${result.risk}）${listed(result.reasons)}`;
  if (result.risk !== "LOW") return `${job.name} のリスクが ${result.risk}${listed(result.reasons)}`;
  return null;
}

export const ciResult = defineChecker({
  name: "ci-result",
  params: Params,
  run(params, { ci, fork }) {
    const hit = (message: string) => ({ path: "", line: null, message });
    if (fork) return [hit("fork の PR では、CI が終わったことが gate に届かないので、CI の結果を使えない")];
    const jobs = ci.filter((job) => job.workflow === params.workflow && reports(params, job));
    if (jobs.length === 0) return [hit(`${params.workflow} に、結果を出した job（${params.jobs.join("、")}）がない`)];
    return jobs.flatMap((job) => problem(job, params.title) ?? []).map(hit);
  },
});
