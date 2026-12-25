import assert from "node:assert/strict";
import { test } from "node:test";
import type { FakeFile, FakePullRequest, FakeReview } from "../fakes/github.ts";
import { withFakes } from "../fakes/msw.ts";
import { TransientError } from "./errors.ts";
import { GitHub, type PullRequest } from "./github.ts";
import type { Annotation, ChangedFile, Outcome } from "./verdict.ts";

const pr: FakePullRequest = {
  number: 3,
  title: "t",
  body: null,
  draft: false,
  state: "open",
  user: { login: "a", type: "User" },
  head: { sha: "head", ref: "feature", repo: { full_name: "o/r" } },
  base: { sha: "base", ref: "main", repo: { full_name: "o/r" } },
  labels: [],
  changed_files: 1,
};

const file = (filename: string): FakeFile => ({
  filename,
  status: "modified",
  additions: 1,
  deletions: 0,
  changes: 1,
  patch: "+x",
});

test("the fake's shapes satisfy what the client reads", () => {
  const read: PullRequest = pr;
  const { sha: _, ...changed }: FakeFile = file("a.ts");
  assert.ok(read && (changed satisfies ChangedFile));
});

const outcome = (annotations: number): Outcome => ({
  verdict: "needs_human",
  conclusion: "action_required",
  title: "t",
  summary: "s".repeat(70_000),
  annotations: Array.from(
    { length: annotations },
    (_, i): Annotation => ({
      path: "a.ts",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "warning",
      title: "x",
      message: "m",
    }),
  ),
});

test("requests carry the token and the repository path", () =>
  withFakes(async ({ github: fake }) => {
    fake.addPullRequest("o", "r", pr, []);
    assert.equal((await new GitHub("tok", "o", "r").pull(3)).head.sha, "head");
    assert.deepEqual(fake.requests[0], {
      method: "GET",
      path: "/repos/o/r/pulls/3",
      authorization: "Bearer tok",
      accept: "application/vnd.github+json",
      body: undefined,
    });
  }));

test("files pages until a short page", () =>
  withFakes(async ({ github: fake }) => {
    fake.addPullRequest(
      "o",
      "r",
      pr,
      Array.from({ length: 230 }, (_, i) => file(`f${i}.ts`)),
    );
    assert.equal((await new GitHub("tok", "o", "r").files(3, "head")).length, 230);
  }));

test("files returns only what the gate judges, so the same diff on another commit reads the same", () =>
  withFakes(async ({ github: fake }) => {
    const renamed: FakeFile = { ...file("b.ts"), status: "renamed", previous_filename: "a.ts" };
    const { patch: _, ...binary } = file("c.png");
    fake.addPullRequest("o", "r", pr, [file("a.ts"), renamed, { ...binary, sha: "blob" }]);
    const read = { status: "modified", additions: 1, deletions: 0 };
    assert.deepEqual(await new GitHub("tok", "o", "r").files(3, "head"), [
      { ...read, filename: "a.ts", patch: "+x" },
      { ...read, filename: "b.ts", previous_filename: "a.ts", status: "renamed", patch: "+x" },
      { ...read, filename: "c.png", sha: "blob" },
    ]);
  }));

test("files rejects the diff of another commit than the one being judged", () =>
  withFakes(async ({ github: fake }) => {
    const client = new GitHub("tok", "o", "r");
    fake.addPullRequest("o", "r", pr, [file("a.ts")]);
    await assert.rejects(client.files(3, "older"), /head が older から変わり/);
    await assert.rejects(client.files(3, "older"), (error) => !(error instanceof TransientError));

    const removed: FakeFile = { ...file("a.ts"), status: "removed", contents_url: "https://x.test/a.ts?ref=base" };
    fake.addPullRequest("o", "r", pr, [removed]);
    assert.equal((await client.files(3, "head")).length, 1);
    fake.addPullRequest("o", "r", pr, [removed, file("b.ts")]);
    await assert.rejects(client.files(3, "older"), /head が older から変わり/);
  }));

test("fileAt reads the file at the given ref, or null when missing", () =>
  withFakes(async ({ github: fake }) => {
    fake.setFile("o", "r", "base", ".github/approve-gate.yml", "extends: standard\n");
    const github = new GitHub("tok", "o", "r");
    assert.equal(await github.fileAt(".github/approve-gate.yml", "base"), "extends: standard\n");
    assert.equal(await github.fileAt(".github/approve-gate.yml", "head"), null);
  }));

test("tip reads the commit a branch points at, whatever characters its name has", () =>
  withFakes(async ({ github: fake }) => {
    const sha = "0123456789abcdef".repeat(4);
    fake.setTip("o", "r", "main", sha.slice(0, 40));
    fake.setTip("o", "r", "release/1.0 #x?", sha);
    const github = new GitHub("tok", "o", "r");
    assert.equal(await github.tip("main"), sha.slice(0, 40));
    assert.equal(await github.tip("release/1.0 #x?"), sha);
    assert.deepEqual(
      fake.requests.map((request) => [request.path, request.accept]),
      [
        ["/repos/o/r/commits/heads/main", "application/vnd.github.sha"],
        ["/repos/o/r/commits/heads/release/1.0%20%23x%3F", "application/vnd.github.sha"],
      ],
    );
    await assert.rejects(github.tip("gone"), /GitHub GET \/commits\/heads\/gone: 422/);
  }));

test("tip refuses anything that is not a commit sha, so a bad reply is not read as a missing config", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    const sha = "0123456789abcdef".repeat(4);
    for (const reply of [
      sha.slice(0, 39),
      `${sha}0`,
      `x${sha.slice(0, 40)}`,
      `${sha.slice(0, 40)}\n`,
      "G".repeat(40),
      "",
    ]) {
      fake.setTip("o", "r", "main", reply);
      await assert.rejects(
        github.tip("main"),
        /GitHub GET \/commits\/heads\/main: コミットの sha が返らなかった/,
        reply,
      );
    }
  }));

test("labelEvents lists who put on and took off which label, oldest first, across pages", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    assert.deepEqual(await github.labelEvents(3), []);
    fake.addIssueEvent("o", "r", 3, {
      id: 9000,
      event: "unlabeled",
      label: { name: "h" },
      actor: { login: "a", type: "User" },
    });
    fake.addIssueEvent("o", "r", 3, {
      id: 10,
      event: "labeled",
      label: { name: "h" },
      actor: { login: "r", type: "User" },
    });
    fake.addIssueEvent("o", "r", 3, { event: "assigned", actor: { login: "r", type: "User" } });
    fake.addIssueEvent("o", "r", 3, { event: "pinned", label: { name: "h" }, actor: { login: "r", type: "User" } });
    fake.addIssueEvent("o", "r", 3, { event: "labeled", actor: { login: "r", type: "User" } });
    for (let i = 0; i < 100; i++) fake.addIssueEvent("o", "r", 3, { event: "renamed", actor: null });
    fake.addIssueEvent("o", "r", 3, { id: 9500, event: "labeled", label: { name: "h" }, actor: null });
    fake.addIssueEvent("o", "r", 4, { event: "labeled", label: { name: "other-pr" }, actor: null });
    assert.deepEqual(await github.labelEvents(3), [
      { action: "labeled", label: "h", actor: "r", actorType: "User" },
      { action: "unlabeled", label: "h", actor: "a", actorType: "User" },
      { action: "labeled", label: "h", actor: null, actorType: null },
    ]);
    assert.deepEqual(
      fake.requests.slice(1).map((request) => request.path),
      ["/repos/o/r/issues/3/events?per_page=100&page=1", "/repos/o/r/issues/3/events?per_page=100&page=2"],
    );
  }));

test("check runs: create, list by name and app, finish in chunks of 50", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    assert.deepEqual(await github.checks("approve-gate", "head", fake.appId), []);
    const id = await github.startCheck("approve-gate", "head", "started:3:main");
    assert.deepEqual(await github.checks("approve-gate", "head", fake.appId), [
      { id, status: "in_progress", external_id: "started:3:main", conclusion: null, summary: null },
    ]);
    assert.deepEqual(await github.checks("approve-gate", "head", 1), []);
    assert.deepEqual(await github.checks("lint", "head", fake.appId), []);
    assert.deepEqual(await github.checks("approve-gate", "other", fake.appId), []);
    assert.equal(
      fake.requests.at(-1)?.path,
      `/repos/o/r/commits/other/check-runs?check_name=approve-gate&app_id=${fake.appId}&filter=all&per_page=100&page=1`,
    );

    assert.equal(fake.checkRuns[0]?.status, "in_progress");
    await github.finishCheck(id, outcome(120), "judged:3:main");
    const [run] = fake.checkRuns;
    assert.ok(run);
    assert.deepEqual(
      fake.requests
        .filter((r) => r.method === "PATCH")
        .map((r) => {
          const body = r.body as {
            status?: string;
            conclusion?: string;
            external_id?: string;
            output: { annotations: unknown[] };
          };
          return [body.output.annotations.length, body.status, body.conclusion, body.external_id];
        }),
      [
        [50, undefined, undefined, undefined],
        [50, undefined, undefined, undefined],
        [20, "completed", "action_required", "judged:3:main"],
      ],
    );
    assert.equal(run.updates, 3);
    assert.equal(run.annotations.length, 120);
    assert.equal(run.status, "completed");
    assert.equal(run.conclusion, "action_required");
    assert.equal(run.external_id, "judged:3:main");
    assert.equal(run.output.summary?.length, 65_000);
    assert.deepEqual(await github.checks("approve-gate", "head", fake.appId), [
      {
        id,
        status: "completed",
        external_id: "judged:3:main",
        conclusion: "action_required",
        summary: "s".repeat(65_000),
      },
    ]);
  }));

test("checks pages until a short page", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    await github.startCheck("approve-gate", "head", "started:0:main");
    const [first] = fake.checkRuns;
    assert.ok(first);
    for (let i = 1; i < 200; i++)
      fake.checkRuns.push({ ...first, id: Number(first.id) - i, external_id: `started:${i}:main` });
    await github.startCheck("approve-gate", "head", "started:200:main");
    const runs = await github.checks("approve-gate", "head", fake.appId);
    assert.equal(runs.length, 201);
    assert.equal(runs.at(-1)?.external_id, "started:200:main");
    assert.equal(fake.requests.filter((r) => r.method === "GET").length, 3);
  }));

test("pullsWithHead lists the open PRs whose head is the commit", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    assert.deepEqual(await github.pullsWithHead("head"), []);
    fake.addPullRequest("o", "r", pr, []);
    fake.addPullRequest("o", "r", { ...pr, number: 4, base: { ...pr.base, ref: "release" } }, []);
    fake.addPullRequest("o", "r", { ...pr, number: 5, state: "closed" }, []);
    fake.addPullRequest("o", "r", { ...pr, number: 6, head: { ...pr.head, sha: "later" } }, []);
    assert.deepEqual(await github.pullsWithHead("head"), [3, 4]);
    assert.deepEqual(await github.pullsWithHead("later"), [6]);
  }));

test("pullsWithHead pages until a short page", () =>
  withFakes(async ({ github: fake }) => {
    for (let i = 1; i <= 100; i++)
      fake.addPullRequest("o", "r", { ...pr, number: i, head: { ...pr.head, sha: `sha${i}` } }, []);
    fake.addPullRequest("o", "r", { ...pr, number: 101 }, []);
    assert.deepEqual(await new GitHub("tok", "o", "r").pullsWithHead("head"), [101]);
    assert.deepEqual(
      fake.requests.map((r) => r.path),
      ["/repos/o/r/pulls?state=open&per_page=100&page=1", "/repos/o/r/pulls?state=open&per_page=100&page=2"],
    );
  }));

test("finishCheck sends no empty chunk when the annotations fill the last one", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    await github.finishCheck(await github.startCheck("approve-gate", "head", "started:3:main"), outcome(100), null);
    assert.equal(fake.checkRuns[0]?.updates, 2);
  }));

test("finishCheck without annotations still completes the check run", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    await github.finishCheck(await github.startCheck("approve-gate", "head", "started:3:main"), outcome(0), null);
    assert.equal(fake.checkRuns[0]?.conclusion, "action_required");
    assert.equal(fake.checkRuns[0]?.external_id, "started:3:main");
    assert.deepEqual(fake.requests.at(-1)?.body, {
      output: { title: "t", summary: "s".repeat(65_000), annotations: [] },
      status: "completed",
      conclusion: "action_required",
    });
  }));

test("findComment only matches our marker posted by our app, across pages", () =>
  withFakes(async ({ github: fake }) => {
    for (let i = 0; i < 120; i++) fake.addComment("o", "r", 3, { body: `c${i}`, performed_via_github_app: null });
    fake.addComment("o", "r", 3, { body: "<!-- approve-gate -->", performed_via_github_app: { id: 99 } });
    fake.addComment("o", "r", 3, { body: "<!-- approve-gate -->", performed_via_github_app: null });
    fake.addComment("o", "r", 3, { body: undefined as never, performed_via_github_app: { id: fake.appId } });
    const ours = fake.addComment("o", "r", 3, {
      body: "<!-- approve-gate -->\nok",
      performed_via_github_app: { id: fake.appId },
    });
    assert.equal(await new GitHub("tok", "o", "r").findComment(3, "<!-- approve-gate -->", fake.appId), ours.id);
    assert.equal(await new GitHub("tok", "o", "r").findComment(4, "<!-- approve-gate -->", fake.appId), null);
  }));

test("upsertComment creates a comment, then edits it", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    await github.upsertComment(3, null, "first");
    const [created] = fake.comments("o", "r", 3);
    assert.ok(created);
    assert.equal(created.body, "first");
    await github.upsertComment(3, created.id, "second");
    assert.deepEqual(
      fake.comments("o", "r", 3).map((c) => c.body),
      ["second"],
    );
  }));

test("errors are raised with the status, except a missing file", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    await assert.rejects(github.pull(3), /404/);
    await assert.rejects(github.finishCheck(12345, outcome(0), null), /404/);
    fake.failNext(/^GET \/repos\/o\/r\/pulls\/3\/files$/, 502);
    await assert.rejects(github.files(3, "head"), /502/);
    fake.failNext(/^GET \/repos\/o\/r\/contents\//, 500);
    await assert.rejects(github.fileAt("a", "main"), /GitHub GET \/contents\/a\?ref=main: 500/);
  }));

test("failures that may pass on a retry are raised as transient", () =>
  withFakes(async ({ github: fake }) => {
    fake.addPullRequest("o", "r", pr, []);
    const github = new GitHub("tok", "o", "r");
    const route = /^GET \/repos\/o\/r\/pulls\/3$/;
    const transient = (error: unknown) => error instanceof TransientError;
    const permanent = (error: unknown) => error instanceof Error && !(error instanceof TransientError);
    for (const [status, headers] of [
      [500, {}],
      [502, {}],
      [429, {}],
      [403, { "retry-after": "60" }],
      [403, { "x-ratelimit-remaining": "0" }],
    ] as const) {
      fake.failNext(route, status, headers);
      await assert.rejects(github.pull(3), transient, `${status} ${JSON.stringify(headers)}`);
    }
    for (const [status, headers] of [
      [403, {}],
      [403, { "x-ratelimit-remaining": "42" }],
      [404, { "retry-after": "60", "x-ratelimit-remaining": "0" }],
      [422, {}],
      [499, {}],
    ] as const) {
      fake.failNext(route, status, headers);
      await assert.rejects(github.pull(3), permanent, `${status} ${JSON.stringify(headers)}`);
    }
    fake.failNext(route, 503);
    await assert.rejects(github.pull(3), { message: 'GitHub GET /pulls/3: 503 {"message":"injected failure"}' });
  }));

test("a dropped connection and a request that takes too long are transient", () =>
  withFakes(async ({ github: fake }) => {
    fake.addPullRequest("o", "r", pr, []);
    const route = /^GET \/repos\/o\/r\/pulls\/3$/;
    fake.dropNext(route);
    await assert.rejects(new GitHub("tok", "o", "r").pull(3), (error) => {
      assert.ok(error instanceof TransientError);
      assert.match(error.message, /^GitHub GET \/pulls\/3: TypeError/);
      return true;
    });
    fake.stallNext(route, 300);
    await assert.rejects(new GitHub("tok", "o", "r", "https://api.github.com", 20).pull(3), (error) => {
      assert.ok(error instanceof TransientError);
      assert.match(error.message, /^GitHub GET \/pulls\/3: TimeoutError/);
      return true;
    });
    fake.stallNext(route, 20);
    assert.equal((await new GitHub("tok", "o", "r").pull(3)).number, 3);
  }));

test("approve submits an approving review on the given commit", () =>
  withFakes(async ({ github: fake }) => {
    await new GitHub("tok", "o", "r").approve(3, "head", "ok");
    assert.deepEqual(
      fake.reviews("o", "r", 3).map(({ commit_id, event, body, state }) => ({ commit_id, event, body, state })),
      [{ commit_id: "head", event: "APPROVE", body: "ok", state: "APPROVED" }],
    );
  }));

test("files stops at 3000 files", () =>
  withFakes(async ({ github: fake }) => {
    fake.addPullRequest(
      "o",
      "r",
      pr,
      Array.from({ length: 3100 }, (_, i) => file(`f${i}.ts`)),
    );
    assert.equal((await new GitHub("tok", "o", "r").files(3, "head")).length, 3000);
    assert.equal(fake.requests.length, 30);
  }));

test("dismissApprovals dismisses only approving reviews by a bot that carry the marker, across pages", () =>
  withFakes(async ({ github: fake }) => {
    const bot = { login: "approve-gate[bot]", type: "Bot" };
    const review = (body: string, state: FakeReview["state"], user: FakeReview["user"]) =>
      fake.addReview("o", "r", 3, { commit_id: "c", event: "APPROVE", body, state, user }).id;
    for (let i = 0; i < 100; i++) review("other", "COMMENTED", bot);
    const ours = review("<!-- m -->\nok", "APPROVED", bot);
    review("<!-- m -->\nok", "APPROVED", { login: "human", type: "User" });
    review("<!-- m -->\nok", "COMMENTED", bot);
    review("<!-- m -->\nok", "DISMISSED", bot);
    review("<!-- m -->\nok", "APPROVED", null);
    review("ok <!-- m -->", "APPROVED", bot);
    const second = review("<!-- m -->", "APPROVED", bot);

    assert.deepEqual(await new GitHub("tok", "o", "r").dismissApprovals(3, "<!-- m -->", "取り下げ"), [ours, second]);
    const dismissed = fake.reviews("o", "r", 3).filter((r) => r.state === "DISMISSED" && r.dismissal);
    assert.deepEqual(
      dismissed.map((r) => [r.id, r.dismissal]),
      [
        [ours, "取り下げ"],
        [second, "取り下げ"],
      ],
    );
    assert.deepEqual(
      fake.requests.filter((r) => r.method === "PUT").map((r) => [r.path, r.body]),
      [
        [`/repos/o/r/pulls/3/reviews/${ours}/dismissals`, { message: "取り下げ", event: "DISMISS" }],
        [`/repos/o/r/pulls/3/reviews/${second}/dismissals`, { message: "取り下げ", event: "DISMISS" }],
      ],
    );
    assert.deepEqual(
      fake.requests.filter((r) => r.method === "GET").map((r) => r.path),
      ["/repos/o/r/pulls/3/reviews?per_page=100&page=1", "/repos/o/r/pulls/3/reviews?per_page=100&page=2"],
    );
  }));

test("dismissApprovals with nothing to dismiss reads one page and dismisses nothing", () =>
  withFakes(async ({ github: fake }) => {
    assert.deepEqual(await new GitHub("tok", "o", "r").dismissApprovals(3, "<!-- m -->", "x"), []);
    assert.equal(fake.requests.length, 1);
  }));

test("ciJobs reads the jobs of the latest finished pull_request run of the workflow", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    const run = { path: "ci.yml", head_sha: "head", event: "pull_request", status: "completed" };
    const plan = { id: 31, name: "plan", conclusion: "success" };
    assert.equal(await github.ciJobs("ci.yml", "head"), null);
    fake.setWorkflowRun("o", "r", { ...run, id: 5, path: "other.yml", jobs: [plan] });
    fake.setWorkflowRun("o", "r", { ...run, id: 6, event: "push", jobs: [plan] });
    fake.setWorkflowRun("o", "r", { ...run, id: 7, head_sha: "old", jobs: [plan] });
    assert.equal(await github.ciJobs("ci.yml", "head"), null);
    fake.setWorkflowRun("o", "r", { ...run, id: 2, jobs: [plan] });
    assert.deepEqual(await github.ciJobs("ci.yml", "head"), [plan]);
    fake.setWorkflowRun("o", "r", { ...run, id: 1, jobs: [] });
    assert.deepEqual(await github.ciJobs("ci.yml", "head"), [plan]);
    fake.setWorkflowRun("o", "r", { ...run, id: 3, status: "in_progress", jobs: [] });
    assert.equal(await github.ciJobs("ci.yml", "head"), null);
    fake.setWorkflowRun("o", "r", { ...run, id: 3, jobs: [plan, { id: 32, name: "again", conclusion: null }] });
    assert.equal(await github.ciJobs("ci.yml", "head"), null);
  }));

test("ciJobs and annotations page until a short page", () =>
  withFakes(async ({ github: fake }) => {
    const github = new GitHub("tok", "o", "r");
    const jobs = Array.from({ length: 101 }, (_, id) => ({ id, name: `j${id}`, conclusion: "success" }));
    const run = { id: 1, path: "ci.yml", head_sha: "head", event: "pull_request", status: "completed", jobs };
    fake.setWorkflowRun("o", "r", run);
    assert.deepEqual(await github.ciJobs("ci.yml", "head"), jobs);
    for (let i = 0; i < 100; i++) fake.addJobAnnotation(9, { title: "t", message: `m${i}` });
    fake.addJobAnnotation(9, { title: null, message: "last" });
    const annotations = await github.annotations(9);
    assert.equal(annotations.length, 101);
    assert.deepEqual(
      [annotations[0], annotations[100]],
      [
        { title: "t", message: "m0" },
        { title: "null", message: "last" },
      ],
    );
  }));
