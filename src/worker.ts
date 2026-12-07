import { CHECK_NAME, type Job, jobFromDelivery, type Skip, skipReason } from "./delivery.ts";
import { type GateDeps, runGate } from "./gate.ts";
import type { GitHub } from "./github.ts";
import {
  COMMENT_MARKER,
  commentBody,
  humanOutcome,
  type Outcome,
  observed,
  shouldComment,
  type Verdict,
} from "./verdict.ts";

export type GitHubClient = Pick<
  GitHub,
  | "pull"
  | "files"
  | "fileAt"
  | "hasCheck"
  | "startCheck"
  | "finishCheck"
  | "findComment"
  | "upsertComment"
  | "approve"
  | "dismissApprovals"
>;

export interface WorkerDeps {
  appId: number;
  github(job: Job): Promise<GitHubClient>;
  review: GateDeps["review"];
  standardRules: GateDeps["standardRules"];
  log(entry: Record<string, unknown>): void;
}

export type JobResult = { skipped: Skip } | { verdict: Verdict; costUsd: number } | { error: string };

export interface SqsRecord {
  messageId: string;
  body: string;
}

async function comment(github: GitHubClient, job: Job, outcome: Outcome, deps: WorkerDeps): Promise<void> {
  try {
    const existing = await github.findComment(job.number, COMMENT_MARKER, deps.appId);
    if (shouldComment(outcome, existing !== null)) {
      await github.upsertComment(job.number, existing, commentBody(outcome, job.headSha));
    }
  } catch (error) {
    deps.log({ job, commentError: String(error) });
  }
}

async function approve(github: GitHubClient, job: Job, deps: WorkerDeps): Promise<void> {
  try {
    await github.approve(job.number, job.headSha, `${COMMENT_MARKER}\napprove-gate: 低リスクと判定したので承認する。`);
  } catch (error) {
    deps.log({ job, approveError: String(error) });
  }
}

async function settleApproval(github: GitHubClient, job: Job, outcome: Outcome, deps: WorkerDeps): Promise<void> {
  if (outcome.conclusion === "success") return approve(github, job, deps);
  try {
    const dismissed = await github.dismissApprovals(
      job.number,
      COMMENT_MARKER,
      `approve-gate: ${job.headSha} の判定が「${outcome.title}」になったので、approve-gate の承認を取り下げる。`,
    );
    if (dismissed.length > 0) deps.log({ job, dismissed });
  } catch (error) {
    deps.log({ job, dismissError: String(error) });
  }
}

export async function processJob(job: Job, deps: WorkerDeps): Promise<JobResult> {
  const github = await deps.github(job);
  const pr = await github.pull(job.number);
  const skipped = skipReason(job, pr, await github.hasCheck(CHECK_NAME, job.headSha, deps.appId));
  if (skipped) {
    deps.log({ job, skipped });
    return { skipped };
  }

  const checkId = await github.startCheck(CHECK_NAME, job.headSha);
  try {
    const result = await runGate(`${job.owner}/${job.repo}`, pr, {
      files: () => github.files(job.number),
      fileAt: (path, ref) => github.fileAt(path, ref),
      standardRules: deps.standardRules,
      review: deps.review,
    });
    const outcome = result.mode === "observe" ? observed(result.outcome) : result.outcome;
    await github.finishCheck(checkId, outcome);
    await settleApproval(github, job, outcome, deps);
    await comment(github, job, outcome, deps);
    deps.log({ job, verdict: result.outcome.verdict, mode: result.mode, costUsd: result.costUsd });
    return { verdict: result.outcome.verdict, costUsd: result.costUsd };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log({ job, error: message });
    const outcome = humanOutcome(`gate がエラーで止まった: ${message}\n\nやり直すときは check run の Re-run を使う。`);
    await github.finishCheck(checkId, outcome);
    await settleApproval(github, job, outcome, deps);
    await comment(github, job, outcome, deps);
    return { error: message };
  }
}

export async function processRecords(records: SqsRecord[], deps: WorkerDeps): Promise<string[]> {
  const failed: string[] = [];
  for (const record of records) {
    try {
      const job = jobFromDelivery(record.body);
      if (job) await processJob(job, deps);
    } catch (error) {
      deps.log({ messageId: record.messageId, error: String(error) });
      failed.push(record.messageId);
    }
  }
  return failed;
}
