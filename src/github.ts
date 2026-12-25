import type { LabelEvent } from "./checks/checker.ts";
import type { CheckRun } from "./delivery.ts";
import { TransientError } from "./errors.ts";
import type { Annotation, ChangedFile, Outcome } from "./verdict.ts";

const MAX_FILES = 3000;
const ANNOTATIONS_PER_REQUEST = 50;
const SUMMARY_LIMIT = 65_000;
const REQUEST_TIMEOUT_MS = 10_000;

function retryable(response: Response): boolean {
  if (response.status >= 500 || response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0")
  );
}

interface Reply {
  status: number;
  body: string;
}

const json = <T>(reply: Reply): T => JSON.parse(reply.body) as T;

export interface PullRequest {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  state: string;
  user: { login: string; type: string };
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  base: { ref: string; sha: string; repo: { full_name: string } };
  labels: { name: string }[];
  changed_files: number;
}

interface DiffEntry extends Omit<ChangedFile, "status" | "sha"> {
  status: string;
  sha: string | null;
  contents_url: string;
}

export function isFork(pr: Pick<PullRequest, "head" | "base">): boolean {
  return pr.head.repo?.full_name !== pr.base.repo.full_name;
}

export class GitHub {
  private readonly token: string;
  private readonly owner: string;
  private readonly repo: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    token: string,
    owner: string,
    repo: string,
    baseUrl = "https://api.github.com",
    timeoutMs = REQUEST_TIMEOUT_MS,
  ) {
    this.token = token;
    this.owner = owner;
    this.repo = repo;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  private async request(
    method: string,
    path: string,
    options: { body?: unknown; accept?: string; allowMissing?: boolean } = {},
  ): Promise<Reply> {
    const { body, accept = "application/vnd.github+json", allowMissing = false } = options;
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.baseUrl}/repos/${this.owner}/${this.repo}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept,
          "x-github-api-version": "2022-11-28",
          "user-agent": "approve-gate",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : null,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new TransientError(`GitHub ${method} ${path}: ${String(error)}`);
    }
    if (!response.ok && !(allowMissing && response.status === 404)) {
      const message = `GitHub ${method} ${path}: ${response.status} ${text}`;
      throw retryable(response) ? new TransientError(message) : new Error(message);
    }
    return { status: response.status, body: text };
  }

  async pull(number: number): Promise<PullRequest> {
    return json(await this.request("GET", `/pulls/${number}`));
  }

  async files(number: number, headSha: string): Promise<ChangedFile[]> {
    const files: ChangedFile[] = [];
    for (let page = 1; files.length < MAX_FILES; page++) {
      const batch = json<DiffEntry[]>(await this.request("GET", `/pulls/${number}/files?per_page=100&page=${page}`));
      for (const { filename, previous_filename, status, sha, additions, deletions, patch, contents_url } of batch) {
        if (status !== "removed" && new URL(contents_url).searchParams.get("ref") !== headSha)
          throw new Error(`判定の間に PR の head が ${headSha} から変わり、別のコミットの差分が返った`);
        files.push({
          filename,
          ...(previous_filename === undefined ? {} : { previous_filename }),
          status,
          ...(sha === null ? {} : { sha }),
          additions,
          deletions,
          ...(patch === undefined ? {} : { patch }),
        });
      }
      if (batch.length < 100) break;
    }
    return files;
  }

  async fileAt(path: string, ref: string): Promise<string | null> {
    const response = await this.request("GET", `/contents/${path}?ref=${encodeURIComponent(ref)}`, {
      accept: "application/vnd.github.raw+json",
      allowMissing: true,
    });
    return response.status === 404 ? null : response.body;
  }

  async tip(branch: string): Promise<string> {
    const ref = branch.split("/").map(encodeURIComponent).join("/");
    const path = `/commits/heads/${ref}`;
    const { body } = await this.request("GET", path, { accept: "application/vnd.github.sha" });
    if (!/^[0-9a-f]{40,64}$/.test(body)) throw new Error(`GitHub GET ${path}: コミットの sha が返らなかった`);
    return body;
  }

  async checks(name: string, headSha: string, appId: number): Promise<CheckRun[]> {
    const runs: CheckRun[] = [];
    for (let page = 1; ; page++) {
      const response = await this.request(
        "GET",
        `/commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${appId}&filter=all&per_page=100&page=${page}`,
      );
      const batch = json<{
        check_runs: {
          id: number;
          status: string;
          external_id: string | null;
          conclusion: string | null;
          output: { summary: string | null };
        }[];
      }>(response).check_runs;
      runs.push(
        ...batch.map(({ id, status, external_id, conclusion, output }) => ({
          id,
          status,
          external_id,
          conclusion,
          summary: output.summary,
        })),
      );
      if (batch.length < 100) return runs;
    }
  }

  async pullsWithHead(headSha: string): Promise<number[]> {
    const numbers: number[] = [];
    for (let page = 1; ; page++) {
      const response = await this.request("GET", `/pulls?state=open&per_page=100&page=${page}`);
      const batch = json<{ number: number; head: { sha: string } }[]>(response);
      numbers.push(...batch.filter((pr) => pr.head.sha === headSha).map((pr) => pr.number));
      if (batch.length < 100) return numbers;
    }
  }

  async labelEvents(number: number): Promise<LabelEvent[]> {
    const events: (LabelEvent & { id: number })[] = [];
    for (let page = 1; ; page++) {
      const response = await this.request("GET", `/issues/${number}/events?per_page=100&page=${page}`);
      const batch =
        json<{ id: number; event: string; label?: { name: string }; actor: { login: string; type: string } | null }[]>(
          response,
        );
      for (const { id, event, label, actor } of batch) {
        if ((event === "labeled" || event === "unlabeled") && label) {
          events.push({
            id,
            action: event,
            label: label.name,
            actor: actor?.login ?? null,
            actorType: actor?.type ?? null,
          });
        }
      }
      if (batch.length < 100) break;
    }
    return events.sort((a, b) => a.id - b.id).map(({ id: _, ...event }) => event);
  }

  async ciJobs(workflow: string, headSha: string): Promise<{ id: number; name: string; conclusion: string }[] | null> {
    const query = `head_sha=${headSha}&event=pull_request&per_page=100`;
    const { workflow_runs } = json<{ workflow_runs: { id: number; path: string; status: string }[] }>(
      await this.request("GET", `/actions/runs?${query}`),
    );
    const [run] = workflow_runs.filter(({ path }) => path === workflow).sort((a, b) => b.id - a.id);
    if (run?.status !== "completed") return null;
    const jobs: { id: number; name: string; conclusion: string | null }[] = [];
    for (let page = 1; jobs.length === (page - 1) * 100; page++) {
      const response = await this.request("GET", `/actions/runs/${run.id}/jobs?per_page=100&page=${page}`);
      jobs.push(...json<{ jobs: typeof jobs }>(response).jobs);
    }
    const finished = jobs.flatMap(({ id, name, conclusion }) => (conclusion === null ? [] : { id, name, conclusion }));
    return finished.length === jobs.length ? finished : null;
  }

  async annotations(checkRunId: number): Promise<{ title: string; message: string }[]> {
    const annotations: { title: string; message: string }[] = [];
    for (let page = 1; ; page++) {
      const response = await this.request("GET", `/check-runs/${checkRunId}/annotations?per_page=100&page=${page}`);
      const batch = json<{ title: string | null; message: string | null }[]>(response);
      annotations.push(...batch.map(({ title, message }) => ({ title: String(title), message: String(message) })));
      if (batch.length < 100) return annotations;
    }
  }

  async startCheck(name: string, headSha: string, externalId: string): Promise<number> {
    const response = await this.request("POST", "/check-runs", {
      body: { name, head_sha: headSha, status: "in_progress", external_id: externalId },
    });
    return json<{ id: number }>(response).id;
  }

  async finishCheck(id: number, outcome: Outcome, externalId: string | null): Promise<void> {
    const chunks: Annotation[][] = [];
    for (let i = 0; i < outcome.annotations.length; i += ANNOTATIONS_PER_REQUEST) {
      chunks.push(outcome.annotations.slice(i, i + ANNOTATIONS_PER_REQUEST));
    }
    if (chunks.length === 0) chunks.push([]);
    const output = { title: outcome.title, summary: outcome.summary.slice(0, SUMMARY_LIMIT) };
    for (const [index, annotations] of chunks.entries()) {
      const last = index === chunks.length - 1;
      await this.request("PATCH", `/check-runs/${id}`, {
        body: {
          output: { ...output, annotations },
          ...(last ? { status: "completed", conclusion: outcome.conclusion } : {}),
          ...(last && externalId ? { external_id: externalId } : {}),
        },
      });
    }
  }

  async findComment(number: number, marker: string, appId: number): Promise<number | null> {
    for (let page = 1; ; page++) {
      const response = await this.request("GET", `/issues/${number}/comments?per_page=100&page=${page}`);
      const comments =
        json<{ id: number; body?: string; performed_via_github_app?: { id: number } | null }[]>(response);
      const found = comments.find((c) => c.body?.startsWith(marker) && c.performed_via_github_app?.id === appId);
      if (found) return found.id;
      if (comments.length < 100) return null;
    }
  }

  async approve(number: number, headSha: string, body: string): Promise<void> {
    await this.request("POST", `/pulls/${number}/reviews`, { body: { commit_id: headSha, event: "APPROVE", body } });
  }

  async dismissApprovals(number: number, marker: string, message: string): Promise<number[]> {
    const ids: number[] = [];
    for (let page = 1; ; page++) {
      const response = await this.request("GET", `/pulls/${number}/reviews?per_page=100&page=${page}`);
      const reviews = json<{ id: number; state: string; body: string; user: { type: string } | null }[]>(response);
      ids.push(
        ...reviews
          .filter((r) => r.state === "APPROVED" && r.user?.type === "Bot" && r.body.startsWith(marker))
          .map((r) => r.id),
      );
      if (reviews.length < 100) break;
    }
    for (const id of ids) {
      await this.request("PUT", `/pulls/${number}/reviews/${id}/dismissals`, { body: { message, event: "DISMISS" } });
    }
    return ids;
  }

  async upsertComment(number: number, existing: number | null, body: string): Promise<void> {
    if (existing) await this.request("PATCH", `/issues/comments/${existing}`, { body: { body } });
    else await this.request("POST", `/issues/${number}/comments`, { body: { body } });
  }
}
