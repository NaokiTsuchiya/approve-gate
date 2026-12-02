export const CHECK_NAME = "approve-gate";

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export interface Job {
  owner: string;
  repo: string;
  number: number;
  installationId: number;
}

type Payload = Record<string, any>;

function unwrap(body: string): { event: string | undefined; payload: Payload } {
  const parsed = JSON.parse(body) as Payload;
  if (parsed && "Data" in parsed) {
    const data = typeof parsed.Data === "string" ? JSON.parse(parsed.Data) : parsed.Data;
    return { event: parsed.Metadata?.["x-github-event"], payload: data };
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
  if (isPullRequest && PR_ACTIONS.has(payload.action)) {
    return { owner, repo, number: payload.pull_request.number, installationId };
  }

  const isCheckRun = event ? event === "check_run" : "check_run" in payload;
  if (isCheckRun && payload.action === "rerequested" && payload.check_run?.name === CHECK_NAME) {
    const number = payload.check_run.pull_requests?.[0]?.number;
    if (typeof number === "number") return { owner, repo, number, installationId };
  }

  return null;
}
