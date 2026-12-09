import {
  CHECK_NAME,
  checkIds,
  type Job,
  jobFromDelivery,
  latestCheck,
  mergedFromDelivery,
  resumableCheck,
  type Skip,
  skipReason,
} from "./delivery.ts";
import { type GateDeps, type GateResult, runGate } from "./gate.ts";
import { type GitHub, isFork } from "./github.ts";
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
  | "checks"
  | "pullsWithHead"
  | "startCheck"
  | "finishCheck"
  | "findComment"
  | "upsertComment"
  | "approve"
  | "dismissApprovals"
>;

export type Switch = "on" | "observe" | "off";

export interface WorkerDeps {
  appId: number;
  github(job: Job): Promise<GitHubClient>;
  review: GateDeps["review"];
  standardRules: GateDeps["standardRules"];
  gateSwitch(repository: string): Promise<Switch>;
  now(): number;
  log(entry: Record<string, unknown>): void;
}

export type JobResult = { skipped: Skip } | { verdict: Verdict; costUsd: number } | { error: string };

export interface SqsRecord {
  messageId: string;
  body: string;
}

const where = (job: Job) => ({ repository: `${job.owner}/${job.repo}`, number: job.number, headSha: job.headSha });

async function comment(github: GitHubClient, job: Job, outcome: Outcome, deps: WorkerDeps): Promise<void> {
  try {
    const existing = await github.findComment(job.number, COMMENT_MARKER, deps.appId);
    if (shouldComment(outcome, existing !== null)) {
      await github.upsertComment(job.number, existing, commentBody(outcome, job.headSha));
    }
  } catch (error) {
    deps.log({ event: "comment-error", ...where(job), error: String(error) });
  }
}

async function approve(github: GitHubClient, job: Job, deps: WorkerDeps): Promise<void> {
  try {
    await github.approve(job.number, job.headSha, `${COMMENT_MARKER}\napprove-gate: 低リスクと判定したので承認する。`);
  } catch (error) {
    deps.log({ event: "approve-error", ...where(job), error: String(error) });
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
    if (dismissed.length > 0) deps.log({ event: "dismissed", ...where(job), reviews: dismissed });
  } catch (error) {
    deps.log({ event: "dismiss-error", ...where(job), error: String(error) });
  }
}

const STOPPED: GateResult = {
  costUsd: 0,
  mode: "enforce",
  rules: [],
  judged: true,
  outcome: humanOutcome("gate を止めているので判定していない（kill switch）。人がレビューする。"),
};

export async function processJob(job: Job, deps: WorkerDeps): Promise<JobResult> {
  const startedAt = deps.now();
  const github = await deps.github(job);
  const pr = await github.pull(job.number);
  const latest = latestCheck(await github.checks(CHECK_NAME, job.headSha, deps.appId));
  const skipped = skipReason(job, pr, latest);
  if (skipped) {
    deps.log({ event: "skipped", ...where(job), reason: skipped });
    return { skipped };
  }

  const ids = checkIds(pr);
  const checkId = resumableCheck(pr, latest) ?? (await github.startCheck(CHECK_NAME, job.headSha, ids.started));
  try {
    const gateSwitch = await deps.gateSwitch(`${job.owner}/${job.repo}`);
    const result =
      gateSwitch === "off"
        ? STOPPED
        : await runGate(`${job.owner}/${job.repo}`, pr, {
            files: () => github.files(job.number),
            sharedWith: async () => (await github.pullsWithHead(job.headSha)).filter((n) => n !== job.number),
            fileAt: (path, ref) => github.fileAt(path, ref),
            standardRules: deps.standardRules,
            review: deps.review,
          });
    const mode = gateSwitch === "observe" ? "observe" : result.mode;
    const outcome = mode === "observe" ? observed(result.outcome) : result.outcome;
    await github.finishCheck(checkId, outcome, result.judged ? ids.judged : null);
    await settleApproval(github, job, outcome, deps);
    await comment(github, job, outcome, deps);
    deps.log({
      event: "verdict",
      ...where(job),
      rerun: job.rerun,
      switch: gateSwitch,
      mode,
      verdict: outcome.verdict,
      conclusion: outcome.conclusion,
      rules: result.rules,
      author: pr.user.login,
      authorType: pr.user.type,
      fork: isFork(pr),
      costUsd: result.costUsd,
      durationMs: deps.now() - startedAt,
    });
    return { verdict: outcome.verdict, costUsd: result.costUsd };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.log({ event: "error", ...where(job), error: message });
    const outcome = humanOutcome(`gate がエラーで止まった: ${message}\n\nやり直すときは check run の Re-run を使う。`);
    await github.finishCheck(checkId, outcome, ids.judged);
    await settleApproval(github, job, outcome, deps);
    await comment(github, job, outcome, deps);
    return { error: message };
  }
}

export async function processRecords(records: SqsRecord[], deps: WorkerDeps): Promise<string[]> {
  const failed: string[] = [];
  for (const record of records) {
    try {
      const merged = mergedFromDelivery(record.body);
      if (merged) deps.log({ event: "merged", ...merged });
      const job = jobFromDelivery(record.body);
      if (job) await processJob(job, deps);
    } catch (error) {
      deps.log({ event: "delivery-error", messageId: record.messageId, error: String(error) });
      failed.push(record.messageId);
    }
  }
  return failed;
}
