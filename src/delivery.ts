import { createHash } from "node:crypto";
import { z } from "zod";

export const CHECK_NAME = "approve-gate";
export const LABEL_PREFIX = "approve-gate";

const Installation = z.object({ id: z.number().int() });
const Repository = z.object({ name: z.string(), owner: z.object({ login: z.string() }) });

const PullRequestDelivery = z.object({
  action: z.enum([
    "opened",
    "synchronize",
    "reopened",
    "ready_for_review",
    "converted_to_draft",
    "labeled",
    "unlabeled",
    "edited",
  ]),
  installation: Installation,
  repository: Repository,
  pull_request: z.object({ number: z.number().int(), head: z.object({ sha: z.string() }) }),
  label: z.object({ name: z.string() }).optional(),
  changes: z.object({ base: z.unknown() }).optional(),
  before: z.string().optional(),
});

const REEVALUATE: readonly string[] = [
  "synchronize",
  "reopened",
  "converted_to_draft",
  "labeled",
  "unlabeled",
  "edited",
];

const PullRequests = z.union([z.tuple([]), z.tuple([z.object({ number: z.number().int() })], z.unknown())]);

const CheckRunDelivery = z.object({
  action: z.literal("rerequested"),
  installation: Installation,
  repository: Repository,
  check_run: z.object({ name: z.literal(CHECK_NAME), head_sha: z.string(), pull_requests: PullRequests }),
});

const CheckSuiteDelivery = z.object({
  action: z.literal("rerequested"),
  installation: Installation,
  repository: Repository,
  check_suite: z.object({ head_sha: z.string(), pull_requests: PullRequests }),
});

const MergeGroupDelivery = z.object({
  action: z.literal("checks_requested"),
  installation: Installation,
  repository: Repository,
  merge_group: z.object({ head_sha: z.string() }),
});

const WorkflowRunDelivery = z.object({
  action: z.literal("completed"),
  installation: Installation,
  repository: Repository,
  workflow_run: z.object({
    event: z.literal("pull_request"),
    path: z.string(),
    head_sha: z.string(),
    pull_requests: z.tuple([z.object({ number: z.number().int() })], z.unknown()),
  }),
});

export interface Job {
  owner: string;
  repo: string;
  number: number;
  installationId: number;
  headSha: string;
  rerun: boolean;
  carryFrom: string[];
  workflow?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function unwrap(body: string): { event: unknown; payload: unknown } {
  const parsed: unknown = JSON.parse(body);
  if (!isObject(parsed) || !("Data" in parsed)) return { event: undefined, payload: parsed };
  const data = typeof parsed.Data === "string" ? JSON.parse(parsed.Data) : parsed.Data;
  return { event: isObject(parsed.Metadata) ? parsed.Metadata["x-github-event"] : undefined, payload: data };
}

function eventOf(event: unknown, payload: unknown): unknown {
  if (event !== undefined || !isObject(payload)) return event;
  return ["check_run", "check_suite", "workflow_run", "merge_group"].find((key) => key in payload) ?? "pull_request";
}

const Owned = z.object({ repository: Repository });

export function ownerFromDelivery(body: string): string | null {
  const parsed = Owned.safeParse(unwrap(body).payload);
  return parsed.success ? parsed.data.repository.owner.login : null;
}

function carryFrom(action: string, headSha: string, before: string | undefined): string[] {
  if (action === "reopened") return [headSha];
  if (action === "synchronize") return before === undefined ? [headSha] : [headSha, before];
  return [];
}

export type Rerequest = Omit<Job, "number">;

type Requested = Rerequest & { number: number | null };

function rerequested(
  installation: z.infer<typeof Installation>,
  repository: z.infer<typeof Repository>,
  checks: { head_sha: string; pull_requests: z.infer<typeof PullRequests> },
): Requested {
  return {
    owner: repository.owner.login,
    repo: repository.name,
    number: checks.pull_requests[0]?.number ?? null,
    installationId: installation.id,
    headSha: checks.head_sha,
    rerun: true,
    carryFrom: [],
  };
}

export function jobFromDelivery(body: string): Job | null {
  const target = requestedFromDelivery(body);
  return target === null || target.number === null ? null : { ...target, number: target.number };
}

export function rerequestWithoutPull(body: string): Rerequest | null {
  const target = requestedFromDelivery(body);
  if (target === null || target.number !== null) return null;
  const { number: _, ...rerequest } = target;
  return rerequest;
}

function requestedFromDelivery(body: string): Requested | null {
  const { event, payload } = unwrap(body);
  switch (eventOf(event, payload)) {
    case "pull_request": {
      const parsed = PullRequestDelivery.safeParse(payload);
      if (!parsed.success) return null;
      const { action, installation, repository, pull_request, label, changes, before } = parsed.data;
      if ((action === "labeled" || action === "unlabeled") && !label?.name.startsWith(LABEL_PREFIX)) return null;
      if (action === "edited" && changes?.base === undefined) return null;
      return {
        owner: repository.owner.login,
        repo: repository.name,
        number: pull_request.number,
        installationId: installation.id,
        headSha: pull_request.head.sha,
        rerun: REEVALUATE.includes(action),
        carryFrom: carryFrom(action, pull_request.head.sha, before),
      };
    }
    case "check_run": {
      const parsed = CheckRunDelivery.safeParse(payload);
      if (!parsed.success) return null;
      return rerequested(parsed.data.installation, parsed.data.repository, parsed.data.check_run);
    }
    case "check_suite": {
      const parsed = CheckSuiteDelivery.safeParse(payload);
      if (!parsed.success) return null;
      return rerequested(parsed.data.installation, parsed.data.repository, parsed.data.check_suite);
    }
    case "workflow_run": {
      const parsed = WorkflowRunDelivery.safeParse(payload);
      if (!parsed.success) return null;
      const { installation, repository, workflow_run } = parsed.data;
      return {
        owner: repository.owner.login,
        repo: repository.name,
        number: workflow_run.pull_requests[0].number,
        installationId: installation.id,
        headSha: workflow_run.head_sha,
        rerun: true,
        carryFrom: [workflow_run.head_sha],
        workflow: workflow_run.path,
      };
    }
    default:
      return null;
  }
}

export interface MergeGroup {
  owner: string;
  repo: string;
  installationId: number;
  headSha: string;
}

export function mergeGroupFromDelivery(body: string): MergeGroup | null {
  const { event, payload } = unwrap(body);
  if (eventOf(event, payload) !== "merge_group") return null;
  const parsed = MergeGroupDelivery.safeParse(payload);
  if (!parsed.success) return null;
  const { installation, repository, merge_group } = parsed.data;
  return {
    owner: repository.owner.login,
    repo: repository.name,
    installationId: installation.id,
    headSha: merge_group.head_sha,
  };
}

const MergedDelivery = z.object({
  action: z.literal("closed"),
  repository: Repository,
  pull_request: z.object({
    number: z.number().int(),
    merged: z.literal(true),
    merge_commit_sha: z.string(),
    body: z.string().nullable(),
  }),
});

export interface Merged {
  repository: string;
  number: number;
  mergeCommitSha: string;
  revertOf: number | null;
}

export function mergedFromDelivery(body: string): Merged | null {
  const { event, payload } = unwrap(body);
  if (eventOf(event, payload) !== "pull_request") return null;
  const parsed = MergedDelivery.safeParse(payload);
  if (!parsed.success) return null;
  const { repository, pull_request } = parsed.data;
  const name = `${repository.owner.login}/${repository.name}`;
  // Stryker disable next-line StringLiteral: 本文が null のときの代わりの文字列は、空でも Stryker の置き換え先でも Reverts の行にならない
  const reverts = /^Reverts ([^\s#]+)#(\d+)\s*$/m.exec(pull_request.body ?? "");
  return {
    repository: name,
    number: pull_request.number,
    mergeCommitSha: pull_request.merge_commit_sha,
    revertOf: reverts?.[1] === name ? Number(reverts[2]) : null,
  };
}

export interface CheckRun {
  id: number;
  status: string;
  external_id: string | null;
  conclusion?: string | null;
  summary?: string | null;
}

export const MERGE_GROUP_ID = "merge-group";

export function checkIds(pr: { number: number; base: { ref: string } }): { started: string; judged: string } {
  const key = `${pr.number}:${pr.base.ref}`;
  return { started: `started:${key}`, judged: `judged:${key}` };
}

type Judged = { number: number; base: { ref: string } };

export function judgedId(pr: Judged, fingerprint: string | null): string {
  const { judged } = checkIds(pr);
  return fingerprint === null ? judged : `${judged}:${fingerprint}`;
}

function isJudged(run: CheckRun | null, pr: Judged): run is CheckRun & { external_id: string } {
  const { judged } = checkIds(pr);
  return run?.external_id === judged || run?.external_id?.startsWith(`${judged}:`) === true;
}

const workflowKey = (workflow: string) => createHash("sha256").update(workflow).digest("hex").slice(0, 8);

export function withWorkflows(fingerprint: string, workflows: string[]): string {
  return [fingerprint, ...workflows.map(workflowKey)].join(".");
}

function usedWorkflow(run: CheckRun | null, pr: Judged, workflow: string): boolean {
  if (!isJudged(run, pr)) return false;
  const fingerprint = run.external_id.slice(checkIds(pr).judged.length);
  return fingerprint.split(".").includes(workflowKey(workflow));
}

export function latestCheck(runs: CheckRun[]): CheckRun | null {
  return runs.reduce<CheckRun | null>((latest, run) => (latest && latest.id > run.id ? latest : run), null);
}

export type Skip = "closed" | "superseded" | "ci-unused" | "already-reviewed";

export function skipReason(
  job: Job,
  pr: { number: number; state: string; head: { sha: string }; base: { ref: string } },
  latest: CheckRun | null,
): Skip | null {
  if (pr.state !== "open") return "closed";
  if (pr.head.sha !== job.headSha) return "superseded";
  if (job.workflow !== undefined && resumableCheck(pr, latest) === null && !usedWorkflow(latest, pr, job.workflow))
    return "ci-unused";
  if (isJudged(latest, pr) && !job.rerun) return "already-reviewed";
  return null;
}

export function resumableCheck(pr: { number: number; base: { ref: string } }, latest: CheckRun | null): number | null {
  return latest && latest.status !== "completed" && latest.external_id === checkIds(pr).started ? latest.id : null;
}

export type Moved = "closed" | "head" | "base";

type Target = { state: string; head: { sha: string }; base: { ref: string } };

export function movedSince(judged: Target, current: Target): Moved | null {
  if (current.state !== "open") return "closed";
  if (current.head.sha !== judged.head.sha) return "head";
  if (current.base.ref !== judged.base.ref) return "base";
  return null;
}

export interface Prior {
  conclusion: "success" | "action_required";
  summary: string;
}

export function inheritable(runs: CheckRun[], pr: Judged, fingerprint: string): Prior | null {
  const id = judgedId(pr, fingerprint);
  const run = latestCheck(runs.filter((candidate) => candidate.external_id === id));
  if (run?.conclusion !== "success" && run?.conclusion !== "action_required") return null;
  return { conclusion: run.conclusion, summary: run.summary ?? "" };
}
