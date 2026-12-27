import {
  CHECK_NAME,
  checkIds,
  inheritable,
  type Job,
  jobFromDelivery,
  judgedId,
  latestCheck,
  MERGE_GROUP_ID,
  type MergeGroup,
  mergedFromDelivery,
  mergeGroupFromDelivery,
  movedSince,
  ownerFromDelivery,
  type Rerequest,
  rerequestWithoutPull,
  resumableCheck,
  type Skip,
  skipReason,
} from "./delivery.ts";
import { TransientError } from "./errors.ts";
import { type GateDeps, type GateResult, runGate } from "./gate.ts";
import { type GitHub, isFork, type PullRequest } from "./github.ts";
import { NO_USAGE, type PullRequestContext, type ReviewResult } from "./review.ts";
import type { Rule } from "./rules.ts";
import {
  auditLines,
  COMMENT_MARKER,
  commentBody,
  humanOutcome,
  mergeGroupOutcome,
  type Outcome,
  observed,
  shouldComment,
  type Verdict,
  withAudit,
} from "./verdict.ts";

export type GitHubClient = Pick<
  GitHub,
  | "pull"
  | "files"
  | "tip"
  | "fileAt"
  | "checks"
  | "pullsWithHead"
  | "labelEvents"
  | "ciJobs"
  | "annotations"
  | "startCheck"
  | "finishCheck"
  | "findComment"
  | "upsertComment"
  | "approve"
  | "dismissApprovals"
>;

export type Switch = "on" | "observe" | "off";

export const MAX_RECEIVES = 3;
export const MIN_JOB_MS = 60_000;

export interface Attempt {
  receiveCount: number;
  deadline: number;
}

export interface WorkerDeps {
  appId: number;
  allowedOwners: readonly string[] | null;
  model: string;
  effort: string;
  version: string;
  github(target: Pick<Job, "owner" | "repo" | "installationId">): Promise<GitHubClient>;
  review(rules: Rule[], pr: PullRequestContext, deadline: number): Promise<ReviewResult>;
  standardRules: GateDeps["standardRules"];
  gateSwitch(repository: string): Promise<Switch>;
  now(): number;
  log(entry: Record<string, unknown>): void;
}

export type JobResult =
  { skipped: Skip } | { waitingFor: string } | { verdict: Verdict; costUsd: number } | { error: string };

export interface SqsRecord {
  messageId: string;
  body: string;
  attributes?: { ApproximateReceiveCount?: string };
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

async function approve(github: GitHubClient, job: Job, record: string[], deps: WorkerDeps): Promise<void> {
  const body = [COMMENT_MARKER, "approve-gate: 低リスクと判定したので承認する。", "", ...record].join("\n");
  try {
    await github.approve(job.number, job.headSha, body);
  } catch (error) {
    deps.log({ event: "approve-error", ...where(job), error: String(error) });
  }
}

async function dismiss(github: GitHubClient, job: Job, title: string, deps: WorkerDeps): Promise<void> {
  try {
    const dismissed = await github.dismissApprovals(
      job.number,
      COMMENT_MARKER,
      `approve-gate: ${job.headSha} の判定が「${title}」になったので、approve-gate の承認を取り下げる。`,
    );
    if (dismissed.length > 0) deps.log({ event: "dismissed", ...where(job), reviews: dismissed });
  } catch (error) {
    deps.log({ event: "dismiss-error", ...where(job), error: String(error) });
  }
}

async function settle(
  github: GitHubClient,
  job: Job,
  pr: PullRequest,
  outcome: Outcome,
  record: string[] | null,
  deps: WorkerDeps,
): Promise<boolean> {
  try {
    const moved = movedSince(pr, await github.pull(job.number));
    if (moved) {
      deps.log({ event: "stale", ...where(job), reason: moved });
      return false;
    }
  } catch (error) {
    deps.log({ event: "recheck-error", ...where(job), error: String(error) });
    return false;
  }
  if (outcome.conclusion === "success" && record) await approve(github, job, record, deps);
  else await dismiss(github, job, outcome.title, deps);
  return true;
}

const STOPPED: GateResult = {
  reasons: ["kill-switch"],
  costUsd: 0,
  usage: NO_USAGE,
  mode: "enforce",
  rules: [],
  cleared: [],
  judged: true,
  configSha: null,
  checked: [],
  reviewed: [],
  skipped: [],
  model: null,
  fingerprint: null,
  inheritedFrom: null,
  waitingFor: null,
  outcome: humanOutcome("gate を止めているので判定していない（kill switch）。人がレビューする。"),
};

export async function processJob(job: Job, deps: WorkerDeps, attempt: Attempt): Promise<JobResult> {
  const startedAt = deps.now();
  const github = await deps.github(job);
  const pr = await github.pull(job.number);
  const latest = latestCheck(await github.checks(CHECK_NAME, job.headSha, deps.appId));
  const skipped = skipReason(job, pr, latest);
  if (skipped) {
    deps.log({ event: "skipped", ...where(job), reason: skipped });
    const handedOver = latest?.status === "completed" && latest.conclusion !== "success";
    if ((skipped === "ci-unused" || skipped === "already-reviewed") && handedOver)
      await dismiss(github, job, "人に委ねる", deps);
    return { skipped };
  }

  const ids = checkIds(pr);
  const checkId = resumableCheck(pr, latest) ?? (await github.startCheck(CHECK_NAME, job.headSha, ids.started));
  let gateSwitch: Switch | null = null;
  const logVerdict = (outcome: Outcome, mode: string | null, result: Omit<GateResult, "outcome" | "mode">) =>
    deps.log({
      event: "verdict",
      ...where(job),
      rerun: job.rerun,
      switch: gateSwitch,
      mode,
      verdict: outcome.verdict,
      conclusion: outcome.conclusion,
      reasons: result.reasons,
      rules: result.rules,
      cleared: result.cleared,
      configSha: result.configSha,
      inheritedFrom: result.inheritedFrom,
      model: result.model,
      effort: deps.effort,
      version: deps.version,
      author: pr.user.login,
      authorType: pr.user.type,
      fork: isFork(pr),
      costUsd: result.costUsd,
      ...result.usage,
      durationMs: deps.now() - startedAt,
    });
  try {
    gateSwitch = await deps.gateSwitch(`${job.owner}/${job.repo}`);
    const result =
      gateSwitch === "off"
        ? STOPPED
        : await runGate(`${job.owner}/${job.repo}`, pr, {
            files: () => github.files(job.number, job.headSha),
            sharedWith: async () => (await github.pullsWithHead(job.headSha)).filter((n) => n !== job.number),
            labelEvents: () => github.labelEvents(job.number),
            ciJobs: (workflow) => github.ciJobs(workflow, job.headSha),
            annotations: (jobId) => github.annotations(jobId),
            tip: (branch) => github.tip(branch),
            fileAt: (path, ref) => github.fileAt(path, ref),
            standardRules: deps.standardRules,
            review: (rules, context) => deps.review(rules, context, attempt.deadline),
            reviewer: [deps.model, deps.effort, deps.version].join(" "),
            inherit: async (fingerprint) => {
              for (const from of job.carryFrom) {
                const prior = inheritable(await github.checks(CHECK_NAME, from, deps.appId), pr, fingerprint);
                if (prior) return { ...prior, from };
              }
              return null;
            },
          });
    if (result.waitingFor !== null) {
      await settle(github, job, pr, result.outcome, null, deps);
      deps.log({ event: "waiting", ...where(job), workflow: result.waitingFor });
      return { waitingFor: result.waitingFor };
    }
    const mode = gateSwitch === "observe" ? "observe" : result.mode;
    const audit = {
      headSha: job.headSha,
      baseRef: pr.base.ref,
      configSha: result.configSha,
      checked: result.checked,
      reviewed: result.reviewed,
      skipped: result.skipped,
      inheritedFrom: result.inheritedFrom,
      model: result.model,
      effort: deps.effort,
      version: deps.version,
    };
    const outcome = withAudit(mode === "observe" ? observed(result.outcome) : result.outcome, audit);
    await github.finishCheck(checkId, outcome, result.judged ? judgedId(pr, result.fingerprint) : null);
    const settled = await settle(github, job, pr, outcome, auditLines(audit), deps);
    if (settled && result.judged) await comment(github, job, outcome, deps);
    logVerdict(outcome, mode, result);
    return { verdict: outcome.verdict, costUsd: result.costUsd };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof TransientError && attempt.receiveCount < MAX_RECEIVES) {
      deps.log({ event: "retry", ...where(job), receiveCount: attempt.receiveCount, error: message });
      throw error;
    }
    deps.log({ event: "error", ...where(job), error: message });
    const outcome = humanOutcome(`gate がエラーで止まった: ${message}\n\nやり直すときは check run の Re-run を使う。`);
    await github.finishCheck(checkId, outcome, ids.judged);
    if (await settle(github, job, pr, outcome, null, deps)) await comment(github, job, outcome, deps);
    logVerdict(outcome, null, { ...STOPPED, reasons: ["error"] });
    return { error: message };
  }
}

async function pullOf(rerequest: Rerequest, messageId: string, deps: WorkerDeps): Promise<Job | null> {
  const github = await deps.github(rerequest);
  const [number] = await github.pullsWithHead(rerequest.headSha);
  if (number !== undefined) return { ...rerequest, number };
  const repository = `${rerequest.owner}/${rerequest.repo}`;
  deps.log({ event: "ignored", messageId, repository, headSha: rerequest.headSha, reason: "no-pull-request" });
  return null;
}

async function passMergeGroup(group: MergeGroup, deps: WorkerDeps): Promise<void> {
  const at = { repository: `${group.owner}/${group.repo}`, headSha: group.headSha };
  const github = await deps.github(group);
  const pulls = await github.pullsWithHead(group.headSha);
  if (pulls.length > 0) {
    deps.log({ event: "ignored", ...at, reason: "merge-group-is-pull-head", pulls });
    return;
  }
  const latest = latestCheck(await github.checks(CHECK_NAME, group.headSha, deps.appId));
  const ours = latest?.external_id === MERGE_GROUP_ID ? latest : null;
  if (ours?.status !== "completed") {
    const id = ours?.id ?? (await github.startCheck(CHECK_NAME, group.headSha, MERGE_GROUP_ID));
    await github.finishCheck(id, mergeGroupOutcome(), null);
  }
  deps.log({ event: "merge-group", ...at });
}

export async function processRecords(records: SqsRecord[], deps: WorkerDeps, deadline: number): Promise<string[]> {
  const failed: string[] = [];
  for (const [index, record] of records.entries()) {
    if (index > 0 && deadline - deps.now() < MIN_JOB_MS) {
      deps.log({ event: "deferred", messageId: record.messageId });
      failed.push(record.messageId);
      continue;
    }
    try {
      const owner = ownerFromDelivery(record.body);
      if (deps.allowedOwners && owner !== null && !deps.allowedOwners.includes(owner.toLowerCase())) {
        deps.log({ event: "ignored", messageId: record.messageId, owner, reason: "owner-not-allowed" });
        continue;
      }
      const merged = mergedFromDelivery(record.body);
      if (merged) deps.log({ event: "merged", ...merged });
      const group = mergeGroupFromDelivery(record.body);
      if (group) await passMergeGroup(group, deps);
      const rerequest = rerequestWithoutPull(record.body);
      const job = rerequest ? await pullOf(rerequest, record.messageId, deps) : jobFromDelivery(record.body);
      const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? 1);
      if (job) await processJob(job, deps, { receiveCount, deadline });
    } catch (error) {
      deps.log({ event: "delivery-error", messageId: record.messageId, error: String(error) });
      failed.push(record.messageId);
    }
  }
  return failed;
}
