export const CHECK_NAME = "approve-gate";

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export interface Job {
  owner: string;
  repo: string;
  number: number;
  installationId: number;
  headSha: string;
  rerun: boolean;
}

interface Payload {
  action?: string;
  installation?: { id?: unknown };
  repository?: { name?: unknown; owner?: { login?: unknown } };
  pull_request?: { number: number; head: { sha: string } };
  check_run?: { name?: string; head_sha: string; pull_requests?: { number?: unknown }[] };
}

interface Envelope {
  Data?: unknown;
  Metadata?: Record<string, string | undefined>;
}

function unwrap(body: string): { event: string | undefined; payload: Payload } {
  const parsed = JSON.parse(body) as Envelope & Payload;
  if (parsed && "Data" in parsed) {
    const data = typeof parsed.Data === "string" ? JSON.parse(parsed.Data) : parsed.Data;
    return { event: parsed.Metadata?.["x-github-event"], payload: data as Payload };
  }
  return { event: undefined, payload: parsed };
}

export function jobFromDelivery(body: string): Job | null {
  const { event, payload } = unwrap(body);
  const installationId = payload.installation?.id;
  const owner = payload.repository?.owner?.login;
  const repo = payload.repository?.name;
  if (typeof installationId !== "number" || typeof owner !== "string" || typeof repo !== "string") return null;

  const isPullRequest = event ? event === "pull_request" : "pull_request" in payload && !("check_run" in payload);
  if (isPullRequest && payload.pull_request && PR_ACTIONS.has(payload.action ?? "")) {
    const { number, head } = payload.pull_request;
    return { owner, repo, number, installationId, headSha: head.sha, rerun: false };
  }

  const isCheckRun = event ? event === "check_run" : "check_run" in payload;
  if (isCheckRun && payload.action === "rerequested" && payload.check_run?.name === CHECK_NAME) {
    const number = payload.check_run.pull_requests?.[0]?.number;
    if (typeof number === "number")
      return { owner, repo, number, installationId, headSha: payload.check_run.head_sha, rerun: true };
  }

  return null;
}

export type Skip = "closed" | "superseded" | "already-reviewed";

export function skipReason(
  job: Job,
  pr: { state: string; head: { sha: string } },
  alreadyChecked: boolean,
): Skip | null {
  if (pr.state !== "open") return "closed";
  if (pr.head.sha !== job.headSha) return "superseded";
  if (alreadyChecked && !job.rerun) return "already-reviewed";
  return null;
}
