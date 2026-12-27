import type { components } from "@octokit/openapi-types";

type Schemas = components["schemas"];
type PullRequestSchema = Schemas["pull-request"];

export interface FakePullRequest {
  number: PullRequestSchema["number"];
  title: PullRequestSchema["title"];
  body: PullRequestSchema["body"];
  draft: NonNullable<PullRequestSchema["draft"]>;
  state: PullRequestSchema["state"];
  user: Pick<Schemas["simple-user"], "login" | "type">;
  head: Pick<PullRequestSchema["head"], "sha" | "ref"> & { repo: Pick<Schemas["repository"], "full_name"> | null };
  base: Pick<PullRequestSchema["base"], "sha" | "ref"> & { repo: Pick<Schemas["repository"], "full_name"> };
  labels: Pick<PullRequestSchema["labels"][number], "name">[];
  changed_files: PullRequestSchema["changed_files"];
}

export type FakeFile = Pick<
  Schemas["diff-entry"],
  "filename" | "previous_filename" | "status" | "additions" | "deletions" | "changes" | "patch"
> &
  Partial<Pick<Schemas["diff-entry"], "contents_url" | "sha">>;

type CheckRunSchema = Schemas["check-run"];

export interface FakeCheckRun {
  id: CheckRunSchema["id"];
  name: CheckRunSchema["name"];
  head_sha: CheckRunSchema["head_sha"];
  status: CheckRunSchema["status"];
  conclusion: CheckRunSchema["conclusion"];
  external_id: CheckRunSchema["external_id"];
  app: { id: number };
  output: { title: string | null; summary: string | null };
  annotations: { path: string; start_line: number; annotation_level: string; message: string }[];
  updates: number;
}

export interface FakeReview {
  id: number;
  commit_id: string;
  event: string;
  body: string;
  state: "APPROVED" | "COMMENTED" | "CHANGES_REQUESTED" | "DISMISSED";
  user: { login: string; type: string } | null;
  dismissal?: string;
}

export interface FakeIssueEvent {
  id: number;
  event: string;
  label?: { name: string };
  actor: { login: string; type: string } | null;
}

export interface FakeComment {
  id: number;
  body: string;
  performed_via_github_app: { id: number } | null;
}

export interface FakeRequest {
  method: string;
  path: string;
  authorization: string | null;
  accept: string | null;
  body: unknown;
}

export type FakeHookDelivery = Pick<
  Schemas["hook-delivery-item"],
  "guid" | "delivered_at" | "redelivery" | "status" | "status_code" | "event" | "action"
> & { id: number };

export interface FakeWorkflowRun {
  id: number;
  path: string;
  head_sha: string;
  event: string;
  status: string;
  jobs: { id: number; name: string; conclusion: string | null }[];
}

interface FakeRepo {
  workflowRuns: FakeWorkflowRun[];
  pulls: Map<number, FakePullRequest>;
  files: Map<number, FakeFile[]>;
  contents: Map<string, string>;
  tips: Map<string, string>;
  comments: Map<number, FakeComment[]>;
  events: Map<number, FakeIssueEvent[]>;
  reviews: Map<number, FakeReview[]>;
}

interface RouteContext {
  owner: string;
  name: string;
  repo: FakeRepo;
  url: URL;
  body: unknown;
  accept: string | null;
}

interface Route {
  method: string;
  pattern: RegExp;
  handle: (match: readonly [string, string], ctx: RouteContext) => Response;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const notFound = () => json({ message: "Not Found" }, 404);

export class FakeGitHub {
  readonly appId: number;
  readonly checkRuns: FakeCheckRun[] = [];
  readonly issuedTokens: { installationId: number; token: string }[] = [];
  readonly requests: FakeRequest[] = [];
  readonly hookDeliveries: FakeHookDelivery[] = [];
  redeliveryStatus = "OK";
  private readonly repos = new Map<string, FakeRepo>();
  private readonly jobAnnotations = new Map<number, { title: string | null; message: string }[]>();
  private nextId = 1000;
  private failures: { match: RegExp; status: number; headers: Record<string, string> }[] = [];
  private stalls: { match: RegExp; ms: number }[] = [];
  private drops: RegExp[] = [];

  constructor(appId = 42) {
    this.appId = appId;
  }

  private repo(owner: string, name: string): FakeRepo {
    const key = `${owner}/${name}`;
    let repo = this.repos.get(key);
    if (!repo) {
      repo = {
        workflowRuns: [],
        pulls: new Map(),
        files: new Map(),
        contents: new Map(),
        tips: new Map(),
        comments: new Map(),
        events: new Map(),
        reviews: new Map(),
      };
      this.repos.set(key, repo);
    }
    return repo;
  }

  addPullRequest(owner: string, name: string, pr: FakePullRequest, files: FakeFile[]): void {
    const repo = this.repo(owner, name);
    repo.pulls.set(pr.number, pr);
    repo.files.set(pr.number, files);
    if (!repo.tips.has(pr.base.ref)) repo.tips.set(pr.base.ref, pr.base.sha);
  }

  setTip(owner: string, name: string, branch: string, sha: string): void {
    this.repo(owner, name).tips.set(branch, sha);
  }

  setFile(owner: string, name: string, ref: string, path: string, content: string): void {
    this.repo(owner, name).contents.set(`${ref}:${path}`, content);
  }

  addComment(owner: string, name: string, number: number, comment: Omit<FakeComment, "id">): FakeComment {
    const created = { id: this.nextId++, ...comment };
    const list = this.repo(owner, name).comments.get(number) ?? [];
    list.push(created);
    this.repo(owner, name).comments.set(number, list);
    return created;
  }

  addIssueEvent(
    owner: string,
    name: string,
    number: number,
    event: Omit<FakeIssueEvent, "id"> & { id?: number },
  ): void {
    const list = this.repo(owner, name).events.get(number) ?? [];
    list.push({ id: this.nextId++, ...event });
    this.repo(owner, name).events.set(number, list);
  }

  setWorkflowRun(owner: string, name: string, run: FakeWorkflowRun): void {
    const repo = this.repo(owner, name);
    repo.workflowRuns = [...repo.workflowRuns.filter(({ id }) => id !== run.id), run];
  }

  addJobAnnotation(jobId: number, annotation: { title: string | null; message: string }): void {
    this.jobAnnotations.set(jobId, [...(this.jobAnnotations.get(jobId) ?? []), annotation]);
  }

  comments(owner: string, name: string, number: number): FakeComment[] {
    return this.repo(owner, name).comments.get(number) ?? [];
  }

  addReview(owner: string, name: string, number: number, review: Omit<FakeReview, "id">): FakeReview {
    const created = { id: this.nextId++, ...review };
    const list = this.repo(owner, name).reviews.get(number) ?? [];
    list.push(created);
    this.repo(owner, name).reviews.set(number, list);
    return created;
  }

  reviews(owner: string, name: string, number: number): FakeReview[] {
    return this.repo(owner, name).reviews.get(number) ?? [];
  }

  addHookDelivery(delivery: Partial<FakeHookDelivery> & Pick<FakeHookDelivery, "guid">): FakeHookDelivery {
    const created = {
      id: this.nextId++,
      delivered_at: new Date().toISOString(),
      redelivery: false,
      status: "OK",
      status_code: 200,
      event: "pull_request",
      action: "opened",
      ...delivery,
    };
    this.hookDeliveries.push(created);
    return created;
  }

  private hooks(request: Request, url: URL): Response | null {
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(url.pathname);
    if (url.pathname !== "/app/hook/deliveries" && !attempt) return null;
    const bearer = request.headers.get("authorization")?.replace(/^bearer /i, "") ?? "";
    if (bearer.split(".").length !== 3) return json({ message: "A JSON web token could not be decoded" }, 401);
    if (attempt && request.method === "POST") {
      const original = this.hookDeliveries.find(({ id }) => id === Number(attempt[1]));
      if (!original) return notFound();
      const failed = this.redeliveryStatus !== "OK";
      this.addHookDelivery({
        guid: original.guid,
        event: original.event,
        action: original.action,
        redelivery: true,
        status: this.redeliveryStatus,
        status_code: failed ? 502 : 200,
      });
      return json({}, 202);
    }
    if (attempt || request.method !== "GET") return notFound();
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const before = Number(url.searchParams.get("cursor")?.replace(/^v1_/, "") ?? Number.POSITIVE_INFINITY);
    const newestFirst = this.hookDeliveries.filter(({ id }) => id < before).sort((a, b) => b.id - a.id);
    const batch = newestFirst.slice(0, perPage);
    const next = new URL(url);
    next.searchParams.set("cursor", `v1_${batch.at(-1)?.id}`);
    return new Response(
      JSON.stringify(
        batch.map((delivery) => ({
          ...delivery,
          duration: 0.1,
          installation_id: 7,
          repository_id: 1,
          throttled_at: null,
        })),
      ),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          ...(newestFirst.length > perPage ? { link: `<${next.href}>; rel="next"` } : {}),
        },
      },
    );
  }

  failNext(match: RegExp, status: number, headers: Record<string, string> = {}): void {
    this.failures.push({ match, status, headers });
  }

  stallNext(match: RegExp, ms: number): void {
    this.stalls.push({ match, ms });
  }

  dropNext(match: RegExp): void {
    this.drops.push(match);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const route_ = `${request.method} ${path}`;
    const text = await request.text();
    const body: unknown = text === "" ? undefined : JSON.parse(text);
    this.requests.push({
      method: request.method,
      path: `${path}${url.search}`,
      authorization: request.headers.get("authorization"),
      accept: request.headers.get("accept"),
      body,
    });
    if (!request.headers.get("user-agent")) return json({ message: "missing user-agent" }, 403);
    if (body !== undefined && request.headers.get("content-type") !== "application/json")
      return json({ message: "unsupported media type" }, 415);
    const failure = this.failures.find((f) => f.match.test(route_));
    if (failure) {
      this.failures.splice(this.failures.indexOf(failure), 1);
      return new Response(JSON.stringify({ message: "injected failure" }), {
        status: failure.status,
        headers: { "content-type": "application/json", ...failure.headers },
      });
    }
    const drop = this.drops.find((d) => d.test(route_));
    if (drop) {
      this.drops.splice(this.drops.indexOf(drop), 1);
      return Response.error();
    }
    const stall = this.stalls.find((d) => d.match.test(route_));
    if (stall) {
      this.stalls.splice(this.stalls.indexOf(stall), 1);
      await new Promise((resolve) => setTimeout(resolve, stall.ms));
    }

    const token = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (token && request.method === "POST") {
      const issued = { installationId: Number(token[1]), token: `ghs_fake_${this.nextId++}` };
      this.issuedTokens.push(issued);
      return json({ token: issued.token, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }

    const hook = this.hooks(request, url);
    if (hook) return hook;

    const scoped = /^\/repos\/([^/]+)\/([^/]+)(\/.*)$/.exec(path);
    if (!scoped) return notFound();
    if (request.headers.get("x-github-api-version") !== "2022-11-28") return json({ message: "bad api version" }, 400);
    const [, owner, name, rest] = scoped as unknown as [string, string, string, string];
    const ctx: RouteContext = {
      owner,
      name,
      repo: this.repo(owner, name),
      url,
      body,
      accept: request.headers.get("accept"),
    };
    for (const route of this.routes) {
      if (route.method !== request.method) continue;
      const match = route.pattern.exec(rest);
      if (match) return route.handle(match as unknown as [string, string], ctx);
    }
    return notFound();
  }

  private readonly routes: Route[] = [
    {
      method: "GET",
      pattern: /^\/actions\/runs$/,
      handle: (_, { repo, url }) => {
        const query = url.searchParams;
        const runs = repo.workflowRuns.filter(
          (run) => run.head_sha === query.get("head_sha") && run.event === query.get("event"),
        );
        return json({ total_count: runs.length, workflow_runs: this.page(runs, url) });
      },
    },
    {
      method: "GET",
      pattern: /^\/actions\/runs\/(\d+)\/jobs$/,
      handle: (m, { repo, url }) => {
        const run = repo.workflowRuns.find(({ id }) => id === Number(m[1]));
        return run ? json({ total_count: run.jobs.length, jobs: this.page(run.jobs, url) }) : notFound();
      },
    },
    {
      method: "GET",
      pattern: /^\/check-runs\/(\d+)\/annotations$/,
      handle: (m, { url }) => json(this.page(this.jobAnnotations.get(Number(m[1])) ?? [], url)),
    },
    {
      method: "GET",
      pattern: /^\/pulls$/,
      handle: (_, { repo, url }) => {
        const state = url.searchParams.get("state") ?? "open";
        const pulls = [...repo.pulls.values()].filter((pr) => state === "all" || pr.state === state);
        return json(this.page(pulls, url));
      },
    },
    {
      method: "GET",
      pattern: /^\/pulls\/(\d+)$/,
      handle: (m, { repo }) => {
        const pr = repo.pulls.get(Number(m[1]));
        return pr ? json(pr) : notFound();
      },
    },
    {
      method: "GET",
      pattern: /^\/pulls\/(\d+)\/files$/,
      handle: (m, { repo, url }) => {
        const head = repo.pulls.get(Number(m[1]))?.head.sha;
        const files = (repo.files.get(Number(m[1])) ?? []).map((file) => ({
          sha: null,
          contents_url: `${url.origin}/contents/${file.filename}?ref=${head}`,
          ...file,
        }));
        return json(this.page(files, url));
      },
    },
    {
      method: "GET",
      pattern: /^\/contents\/(.+)$/,
      handle: (m, { repo, url, accept }) => {
        const content = repo.contents.get(`${url.searchParams.get("ref")}:${decodeURIComponent(m[1])}`);
        if (content === undefined) return notFound();
        return accept === "application/vnd.github.raw+json"
          ? new Response(content, { status: 200 })
          : json({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64") });
      },
    },
    {
      method: "GET",
      pattern: /^\/commits\/heads\/(.+)$/,
      handle: (m, { repo, accept }) => {
        const sha = repo.tips.get(decodeURIComponent(m[1]));
        if (sha === undefined) return json({ message: `No commit found for SHA: heads/${m[1]}` }, 422);
        return accept === "application/vnd.github.sha" ? new Response(sha, { status: 200 }) : json({ sha });
      },
    },
    {
      method: "GET",
      pattern: /^\/commits\/([^/]+)\/check-runs$/,
      handle: (m, { url }) => {
        const appId = url.searchParams.get("app_id");
        const checkName = url.searchParams.get("check_name");
        const runs = this.checkRuns.filter(
          (run) =>
            run.head_sha === m[1] && (!checkName || run.name === checkName) && (!appId || run.app.id === Number(appId)),
        );
        return json({ total_count: runs.length, check_runs: this.page(runs, url) });
      },
    },
    {
      method: "POST",
      pattern: /^\/check-runs$/,
      handle: (_, { body }) => {
        const input = body as {
          name: string;
          head_sha: string;
          status: FakeCheckRun["status"];
          external_id?: string;
        };
        if (!["queued", "in_progress", "completed"].includes(input.status)) return json({ message: "bad status" }, 422);
        const run: FakeCheckRun = {
          id: this.nextId++,
          name: input.name,
          head_sha: input.head_sha,
          status: input.status,
          conclusion: null,
          external_id: input.external_id ?? null,
          app: { id: this.appId },
          output: { title: null, summary: null },
          annotations: [],
          updates: 0,
        };
        this.checkRuns.push(run);
        return json(run, 201);
      },
    },
    {
      method: "PATCH",
      pattern: /^\/check-runs\/(\d+)$/,
      handle: (m, { body }) => {
        const run = this.checkRuns.find((r) => r.id === Number(m[1]));
        if (!run) return notFound();
        const input = body as {
          status?: FakeCheckRun["status"];
          conclusion?: FakeCheckRun["conclusion"];
          external_id?: string;
          output?: { title: string; summary: string; annotations?: FakeCheckRun["annotations"] };
        };
        if (input.output?.annotations && input.output.annotations.length > 50)
          return json({ message: "too many" }, 422);
        run.updates++;
        if (input.status) run.status = input.status;
        if (input.conclusion) run.conclusion = input.conclusion;
        if (input.external_id) run.external_id = input.external_id;
        if (input.output) {
          run.output = { title: input.output.title, summary: input.output.summary };
          run.annotations.push(...(input.output.annotations ?? []));
        }
        return json(run);
      },
    },
    {
      method: "POST",
      pattern: /^\/pulls\/(\d+)\/reviews$/,
      handle: (m, { owner, name, body }) => {
        const input = body as { commit_id: string; event: string; body: string };
        const review = this.addReview(owner, name, Number(m[1]), {
          ...input,
          state: input.event === "APPROVE" ? "APPROVED" : "COMMENTED",
          user: { login: "approve-gate[bot]", type: "Bot" },
        });
        return json(review);
      },
    },
    {
      method: "GET",
      pattern: /^\/pulls\/(\d+)\/reviews$/,
      handle: (m, { repo, url }) => json(this.page(repo.reviews.get(Number(m[1])) ?? [], url)),
    },
    {
      method: "PUT",
      pattern: /^\/pulls\/(\d+)\/reviews\/(\d+)\/dismissals$/,
      handle: (m, { repo, body }) => {
        const review = repo.reviews.get(Number(m[1]))?.find((r) => r.id === Number((m as unknown as string[])[2]));
        if (!review) return notFound();
        const input = body as { message?: unknown; event?: unknown };
        if (typeof input?.message !== "string" || input.event !== "DISMISS") return json({ message: "bad" }, 422);
        if (review.state !== "APPROVED" && review.state !== "CHANGES_REQUESTED")
          return json({ message: "Can not dismiss a commented pull request review" }, 422);
        review.state = "DISMISSED";
        review.dismissal = input.message;
        return json(review);
      },
    },
    {
      method: "GET",
      pattern: /^\/issues\/(\d+)\/events$/,
      handle: (m, { repo, url }) => json(this.page(repo.events.get(Number(m[1])) ?? [], url)),
    },
    {
      method: "GET",
      pattern: /^\/issues\/(\d+)\/comments$/,
      handle: (m, { repo, url }) => json(this.page(repo.comments.get(Number(m[1])) ?? [], url)),
    },
    {
      method: "POST",
      pattern: /^\/issues\/(\d+)\/comments$/,
      handle: (m, { owner, name, body }) => {
        if (typeof (body as { body?: unknown } | undefined)?.body !== "string") return json({ message: "body" }, 422);
        return json(
          this.addComment(owner, name, Number(m[1]), {
            body: (body as { body: string }).body,
            performed_via_github_app: { id: this.appId },
          }),
          201,
        );
      },
    },
    {
      method: "PATCH",
      pattern: /^\/issues\/comments\/(\d+)$/,
      handle: (m, { repo, body }) => {
        for (const list of repo.comments.values()) {
          const comment = list.find((c) => c.id === Number(m[1]));
          if (comment) {
            comment.body = (body as { body: string }).body;
            return json(comment);
          }
        }
        return notFound();
      },
    },
  ];

  private page<T>(items: T[], url: URL): T[] {
    const perPage = Number(url.searchParams.get("per_page") ?? 30);
    const page = Number(url.searchParams.get("page") ?? 1);
    return items.slice((page - 1) * perPage, page * perPage);
  }
}
