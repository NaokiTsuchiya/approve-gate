import assert from "node:assert/strict";
import { test } from "node:test";
import type { LabelEvent } from "./checks/checker.ts";
import type { CheckRun, Job } from "./delivery.ts";
import { TransientError } from "./errors.ts";
import type { PullRequest } from "./github.ts";
import { NO_USAGE, type ReviewResult } from "./review.ts";
import type { Outcome } from "./verdict.ts";
import {
  type Attempt,
  type GitHubClient,
  MAX_RECEIVES,
  MIN_JOB_MS,
  processJob as runJob,
  processRecords as runRecords,
  type SqsRecord,
  type WorkerDeps,
} from "./worker.ts";

const FIRST: Attempt = { receiveCount: 1, deadline: 900_000 };
const processJob = (job: Job, deps: WorkerDeps, attempt = FIRST) => runJob(job, deps, attempt);
const processRecords = (records: SqsRecord[], deps: WorkerDeps, deadline = FIRST.deadline) =>
  runRecords(records, deps, deadline);

const job: Job = { owner: "o", repo: "r", number: 1, installationId: 7, headSha: "head", rerun: false, carryFrom: [] };

interface FakeOptions {
  pr?: Partial<PullRequest>;
  later?: Partial<PullRequest>;
  failRecheck?: boolean;
  checks?: readonly CheckRun[];
  checksAt?: Record<string, readonly CheckRun[]>;
  pullsWithHead?: number[];
  labelEvents?: LabelEvent[];
  ciJobs?: { id: number; name: string; conclusion: string }[];
  annotations?: { title: string; message: string }[];
  existingComment?: number | null;
  review?: () => Promise<ReviewResult>;
  failComments?: boolean;
  failApprove?: boolean;
  config?: string;
  approvals?: number[];
  failDismiss?: boolean;
  gateSwitch?: WorkerDeps["gateSwitch"];
  allowedOwners?: string[];
}

function fail(message: string): never {
  throw new Error(message);
}

function setup(options: FakeOptions = {}) {
  const events: string[] = [];
  const finished: Outcome[] = [];
  const comments: { existing: number | null; body: string }[] = [];
  const approvals: string[] = [];
  const reviewed: string[] = [];
  const dismissals: { marker: string; message: string }[] = [];
  const started: string[] = [];
  const finishedAs: { id: number; externalId: string | null }[] = [];
  const shared: number[][] = [];
  const deadlines: number[] = [];
  const asked: string[] = [];
  const ciAsked: string[] = [];
  const targets: unknown[] = [];
  const startedOn: string[] = [];
  let pulls = 0;
  const github: GitHubClient = {
    pull: async () => ({
      ...(pulls++ > 0 && options.failRecheck ? fail("pulls down") : {}),
      number: 1,
      title: "t",
      body: "",
      draft: false,
      state: "open",
      user: { login: "a", type: "User" },
      head: { sha: "head", ref: "feature", repo: { full_name: "o/r" } },
      base: { ref: "main", sha: "base", repo: { full_name: "o/r" } },
      labels: [],
      changed_files: 1,
      ...options.pr,
      ...(pulls > 1 ? options.later : {}),
    }),
    files: async () => [{ filename: "a.ts", additions: 1, deletions: 0, patch: "+x" }],
    tip: async () => "tip-of-base",
    fileAt: async () => options.config ?? null,
    checks: async (_name, headSha) => {
      asked.push(headSha);
      return [...(options.checksAt?.[headSha] ?? options.checks ?? [])];
    },
    pullsWithHead: async () => options.pullsWithHead ?? [1],
    labelEvents: async () => options.labelEvents ?? [],
    ciJobs: async (workflow, headSha) => {
      ciAsked.push(`${workflow} ${headSha}`);
      return options.ciJobs ?? null;
    },
    annotations: async (jobId) => {
      ciAsked.push(`job ${jobId}`);
      return options.annotations ?? [];
    },
    startCheck: async (_name, headSha, externalId) => {
      events.push("start");
      startedOn.push(headSha);
      started.push(externalId);
      return 5;
    },
    finishCheck: async (id, outcome, externalId) => {
      events.push("finish");
      finished.push(outcome);
      finishedAs.push({ id, externalId });
    },
    findComment: async () => {
      if (options.failComments) throw new Error("comments down");
      return options.existingComment ?? null;
    },
    upsertComment: async (_number, existing, body) => {
      comments.push({ existing, body });
    },
    approve: async (_number, headSha, body) => {
      if (options.failApprove) throw new Error("approve failed");
      events.push(`approve ${headSha}`);
      approvals.push(body);
    },
    dismissApprovals: async (_number, marker, message) => {
      if (options.failDismiss) throw new Error("dismiss failed");
      events.push("dismiss");
      dismissals.push({ marker, message });
      return options.approvals ?? [];
    },
  };
  const logs: Record<string, unknown>[] = [];
  let clock = 1000;
  const deps: WorkerDeps = {
    appId: 42,
    allowedOwners: options.allowedOwners ?? null,
    model: "claude-test",
    effort: "medium",
    version: "v1",
    github: async (target) => {
      targets.push(target);
      return github;
    },
    review: async (_rules, context, deadline) => {
      deadlines.push(deadline);
      reviewed.push(context.repository);
      shared.push(context.sharedWith);
      return options.review
        ? options.review()
        : {
            summary: "ok",
            findings: [],
            needsHumanReason: null,
            cleared: ["s"],
            costUsd: 0.2,
            usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3 },
            model: "claude-test",
          };
    },
    standardRules: () => [{ id: "s", title: "S", severity: "human", locked: false, body: "", source: "standard" }],
    gateSwitch: options.gateSwitch ?? (async () => "on"),
    now: () => (clock += 250),
    log: (entry) => logs.push(entry),
  };
  return {
    deps,
    events,
    finished,
    comments,
    logs,
    approvals,
    reviewed,
    dismissals,
    started,
    finishedAs,
    shared,
    deadlines,
    asked,
    ciAsked,
    targets,
    startedOn,
  };
}

const judged: CheckRun = { id: 9, status: "completed", external_id: "judged:1:main", conclusion: "success" };

test("a clean PR gets a successful check run and no comment", async () => {
  const { deps, events, finished, comments, approvals, reviewed } = setup();
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(reviewed, ["o/r"]);
  const record = [
    "- 判定したコミット: `head`",
    "- base: `main`（設定を読んだコミット: `tip-of-base`）",
    "- 機械のチェックで見たルール: なし",
    "- Claude が見たルール: `s`（`claude-test`、effort `medium`）",
    "- approve-gate のバージョン: `v1`",
  ];
  assert.deepEqual(approvals, [
    ["<!-- approve-gate -->", "approve-gate: 低リスクと判定したので承認する。", "", ...record].join("\n"),
  ]);
  assert.deepEqual(events, ["start", "finish", "approve head"]);
  assert.equal(finished[0]?.conclusion, "success");
  assert.equal(finished[0]?.summary, ["ok", "", "### 判定の記録", ...record].join("\n"));
  assert.equal(comments.length, 0);
});

test("a failed approval is logged and leaves the check run as it is", async () => {
  const { deps, finished, logs } = setup({ failApprove: true });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.equal(finished[0]?.conclusion, "success");
  assert.match(String(logs.find((l) => l.event === "approve-error")?.error), /approve failed/);
});

test("findings are reported on the check run and as a comment", async () => {
  const { deps, events, finished, comments } = setup({
    review: async () => ({
      summary: "bad",
      findings: [{ rule_id: "s", path: "a.ts", line: 1, message: "m" }],
      needsHumanReason: null,
      cleared: [],
      costUsd: 0.2,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  assert.deepEqual(await processJob(job, deps), { verdict: "needs_human", costUsd: 0.2 });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.equal(comments.length, 1);
  assert.equal(comments[0]?.existing, null);
});

test("an existing comment is updated even when the PR is now clean", async () => {
  const { deps, comments } = setup({ existingComment: 11 });
  await processJob(job, deps);
  assert.equal(comments[0]?.existing, 11);
});

test("superseded heads and duplicate deliveries do not create check runs", async () => {
  for (const [options, reason] of [
    [{ pr: { head: { sha: "newer", ref: "feature", repo: null } } }, "superseded"],
    [{ checks: [judged] }, "already-reviewed"],
    [{ pr: { state: "closed" } }, "closed"],
  ] as const) {
    const { deps, events } = setup(options);
    assert.deepEqual(await processJob(job, deps), { skipped: reason });
    assert.deepEqual(events, []);
  }
});

test("a re-run reviews again even when a check run exists", async () => {
  const { deps, events } = setup({ checks: [judged] });
  assert.ok("verdict" in (await processJob({ ...job, rerun: true }, deps)));
  assert.deepEqual(events, ["start", "finish", "approve head"]);
});

test("the check run is created for the PR and its base, and marked as judged when it closes", async () => {
  const clean = setup();
  await processJob(job, clean.deps);
  assert.deepEqual(clean.started, ["started:1:main"]);
  assert.equal(clean.finishedAs[0]?.id, 5);
  assert.match(clean.finishedAs[0]?.externalId ?? "", /^judged:1:main:[0-9a-f]{32}$/);

  const retargeted = setup({ pr: { base: { ref: "release", sha: "base", repo: { full_name: "o/r" } } } });
  await processJob(job, retargeted.deps);
  assert.deepEqual(retargeted.started, ["started:1:release"]);
  assert.match(retargeted.finishedAs[0]?.externalId ?? "", /^judged:1:release:[0-9a-f]{32}$/);
  assert.notEqual(retargeted.finishedAs[0]?.externalId?.split(":")[3], clean.finishedAs[0]?.externalId?.split(":")[3]);

  const failing = setup({
    review: async () => {
      throw new Error("down");
    },
  });
  await processJob(job, failing.deps);
  assert.deepEqual(failing.finishedAs, [{ id: 5, externalId: "judged:1:main" }]);

  const stopped = setup({ gateSwitch: async () => "off" });
  await processJob(job, stopped.deps);
  assert.deepEqual(stopped.finishedAs, [{ id: 5, externalId: "judged:1:main" }]);
});

test("a draft's check run fails without a comment and is not marked as judged, so Ready for review is judged", async () => {
  const draft = setup({ pr: { draft: true }, existingComment: 9 });
  await processJob(job, draft.deps);
  assert.equal(draft.finished[0]?.conclusion, "action_required");
  assert.deepEqual(draft.comments, []);
  assert.deepEqual(draft.finishedAs, [{ id: 5, externalId: null }]);

  const ready = setup({ checks: [{ id: 5, status: "completed", external_id: "started:1:main" }] });
  assert.deepEqual(await processJob(job, ready.deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(ready.events, ["start", "finish", "approve head"]);
});

test("only the latest check run on the commit decides whether the PR was judged", async () => {
  const backToReady = setup({ checks: [judged, { id: 12, status: "completed", external_id: "started:1:main" }] });
  assert.ok("verdict" in (await processJob(job, backToReady.deps)));
  const otherPr = setup({ checks: [judged, { id: 12, status: "completed", external_id: "judged:2:main" }] });
  assert.ok("verdict" in (await processJob(job, otherPr.deps)));
  const rejudged = setup({ checks: [{ id: 3, status: "completed", external_id: "started:1:main" }, judged] });
  assert.deepEqual(await processJob(job, rejudged.deps), { skipped: "already-reviewed" });
});

test("a check run left in progress by a failed attempt is finished instead of skipped", async () => {
  const { deps, events, finishedAs } = setup({
    checks: [{ id: 8, status: "in_progress", external_id: "started:1:main" }],
  });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(events, ["finish", "approve head"]);
  assert.equal(finishedAs[0]?.id, 8);
  assert.match(finishedAs[0]?.externalId ?? "", /^judged:1:main:[0-9a-f]{32}$/);
});

test("the other open PRs on the same head commit reach the gate, without this PR", async () => {
  const alone = setup();
  await processJob(job, alone.deps);
  assert.deepEqual(alone.shared, [[]]);
  const sharing = setup({ pullsWithHead: [4, 1, 9] });
  await processJob(job, sharing.deps);
  assert.deepEqual(sharing.shared, [[4, 9]]);
});

test("a failing review closes the check run as needing a human instead of retrying", async () => {
  const { deps, events, finished, comments, logs } = setup({
    review: async () => {
      throw new Error("credit balance is too low");
    },
  });
  assert.deepEqual(await processJob(job, deps), { error: "credit balance is too low" });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.deepEqual(logs, [
    { event: "error", repository: "o/r", number: 1, headSha: "head", error: "credit balance is too low" },
    {
      event: "verdict",
      repository: "o/r",
      number: 1,
      headSha: "head",
      rerun: false,
      switch: "on",
      mode: null,
      verdict: "needs_human",
      conclusion: "action_required",
      reasons: ["error"],
      rules: [],
      cleared: [],
      configSha: null,
      inheritedFrom: null,
      model: null,
      effort: "medium",
      version: "v1",
      author: "a",
      authorType: "User",
      fork: false,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      durationMs: 250,
    },
  ]);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.match(finished[0]?.summary, /credit balance is too low/);
  assert.equal(comments.length, 1);
});

test("a failing comment does not fail the job", async () => {
  const { deps, logs } = setup({
    failComments: true,
    review: async () => ({
      summary: "",
      findings: [],
      needsHumanReason: "unclear",
      cleared: [],
      costUsd: 0,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  assert.ok("verdict" in (await processJob(job, deps)));
  assert.match(String(logs.find((l) => l.event === "comment-error")?.error), /comments down/);
});

test("processRecords reports only records that failed before a check run existed", async () => {
  const { deps } = setup();
  const failing: WorkerDeps = {
    ...deps,
    github: async () => {
      throw new Error("token");
    },
  };
  const delivery = JSON.stringify({
    installation: { id: 7 },
    repository: { name: "r", owner: { login: "o" } },
    action: "opened",
    pull_request: { number: 1, head: { sha: "head" } },
  });
  const records = [
    { messageId: "ok", body: JSON.stringify({ action: "labeled" }) },
    { messageId: "bad", body: delivery },
  ];
  assert.deepEqual(await processRecords(records, failing), ["bad"]);
  assert.deepEqual(await processRecords(records, deps), []);
});

test("deliveries from owners outside the allowlist are ignored without calling GitHub", async () => {
  const delivery = (owner: string, extra: Record<string, unknown> = {}) => ({
    messageId: owner,
    body: JSON.stringify({
      installation: { id: 7 },
      repository: { name: "r", owner: { login: owner } },
      action: "opened",
      pull_request: { number: 1, head: { sha: "head" } },
      ...extra,
    }),
  });
  const merged = { action: "closed", pull_request: { number: 1, merged: true, merge_commit_sha: "c", body: null } };

  const { deps, events, logs } = setup({ allowedOwners: ["o", "mine"] });
  const records = [delivery("stranger"), delivery("Stranger", merged), delivery("O"), delivery("Mine", merged)];
  assert.deepEqual(await processRecords(records, deps), []);
  assert.deepEqual(events, ["start", "finish", "approve head"]);
  assert.deepEqual(
    logs.map((entry) => [entry.event, entry.messageId ?? entry.repository, entry.owner, entry.reason]),
    [
      ["ignored", "stranger", "stranger", "owner-not-allowed"],
      ["ignored", "Stranger", "Stranger", "owner-not-allowed"],
      ["verdict", "O/r", undefined, undefined],
      ["merged", "Mine/r", undefined, undefined],
    ],
  );

  const open = setup();
  assert.deepEqual(await processRecords([delivery("stranger")], open.deps), []);
  assert.deepEqual(open.events, ["start", "finish", "approve head"]);

  const unowned = setup({ allowedOwners: ["o"] });
  assert.deepEqual(
    await processRecords([{ messageId: "m", body: JSON.stringify({ action: "labeled" }) }], unowned.deps),
    [],
  );
  assert.deepEqual(unowned.logs, []);
});

test("observe mode records the verdict on a neutral check run without approving or commenting", async () => {
  const { deps, events, finished, comments, logs } = setup({ config: "mode: observe\n" });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.equal(finished[0]?.conclusion, "neutral");
  assert.equal(finished[0]?.title, "observe: 承認");
  assert.equal(comments.length, 0);
  assert.equal(logs[0]?.mode, "observe");
  assert.equal(logs[0]?.conclusion, "neutral");

  const human = setup({
    config: "mode: observe\n",
    review: async () => ({
      summary: "",
      findings: [],
      needsHumanReason: "unclear",
      cleared: [],
      costUsd: 0,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  assert.deepEqual(await processJob(job, human.deps), { verdict: "needs_human", costUsd: 0 });
  assert.equal(human.finished[0]?.conclusion, "neutral");
  assert.equal(human.finished[0]?.title, "observe: 人に委ねる");
  assert.equal(human.comments.length, 0);
});

test("each verdict is logged as one structured entry", async () => {
  const { deps, logs } = setup({ pr: { user: { login: "bot[bot]", type: "Bot" } } });
  await processJob(job, deps);
  assert.deepEqual(logs, [
    {
      event: "verdict",
      repository: "o/r",
      number: 1,
      headSha: "head",
      rerun: false,
      switch: "on",
      mode: "enforce",
      verdict: "approve",
      conclusion: "success",
      reasons: [],
      rules: [],
      cleared: ["s"],
      configSha: "tip-of-base",
      inheritedFrom: null,
      model: "claude-test",
      effort: "medium",
      version: "v1",
      author: "bot[bot]",
      authorType: "Bot",
      fork: false,
      costUsd: 0.2,
      inputTokens: 11,
      outputTokens: 7,
      cacheReadTokens: 5,
      cacheWriteTokens: 3,
      durationMs: 250,
    },
  ]);

  const human = setup({
    review: async () => ({
      summary: "",
      findings: [{ rule_id: "s", path: "a.ts", line: 1, message: "m" }],
      needsHumanReason: null,
      cleared: [],
      costUsd: 0.1,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  await processJob(job, human.deps);
  assert.deepEqual(human.logs[0]?.rules, ["s"]);
  assert.deepEqual(human.logs[0]?.reasons, ["rule"]);
  assert.equal(human.logs[0]?.conclusion, "action_required");
});

test("the label history of the PR reaches the checks, so a label the author took off still asks for a human", async () => {
  const request = { label: "approve-gate/human", actor: "reviewer", actorType: "User" };
  const { deps, finished, reviewed } = setup({
    labelEvents: [
      { ...request, action: "labeled" },
      { ...request, action: "unlabeled", actor: "a" },
    ],
  });
  deps.standardRules = () => [
    {
      id: "human-requested",
      title: "H",
      severity: "human",
      locked: true,
      body: "",
      source: "standard",
      check: { name: "labels", params: { names: ["approve-gate/human"], sticky: true } },
    },
    { id: "s", title: "S", severity: "human", locked: false, body: "", source: "standard" },
  ];
  assert.deepEqual(await processJob(job, deps), { verdict: "needs_human", costUsd: 0 });
  assert.match(finished[0]?.summary ?? "", /`human-requested`: ラベル approve-gate\/human は外されているが/);
  assert.deepEqual(reviewed, []);
});

test("a push that leaves the diff, title, body and rules as they were carries the verdict over without calling Claude", async () => {
  const first = setup();
  await processJob(job, first.deps);
  const judgedAs = first.finishedAs[0]?.externalId as string;
  const prior = (conclusion: string, id = 3): CheckRun => ({
    id,
    status: "completed",
    external_id: judgedAs,
    conclusion,
    summary: first.finished[0]?.summary as string,
  });
  const pushed = { ...job, rerun: true, carryFrom: ["head", "old"] };

  const approved = setup({ checksAt: { old: [prior("success")] } });
  assert.deepEqual(await processJob(pushed, approved.deps), { verdict: "approve", costUsd: 0 });
  assert.deepEqual(approved.reviewed, []);
  assert.deepEqual(approved.asked, ["head", "head", "old"]);
  assert.deepEqual(approved.events, ["start", "finish", "approve head"]);
  assert.equal(
    approved.finished[0]?.summary,
    [
      "差分・タイトル・本文・ルールが old のときと同じなので、そのときの判定を引き継いだ。Claude は呼んでいない。",
      "",
      "ok",
      "",
      "### 判定の記録",
      "- 判定したコミット: `head`",
      "- base: `main`（設定を読んだコミット: `tip-of-base`）",
      "- 機械のチェックで見たルール: なし",
      "- Claude が見たルール: なし（`old` の判定を引き継いだ）",
      "- approve-gate のバージョン: `v1`",
    ].join("\n"),
  );
  assert.deepEqual(approved.finishedAs, [{ id: 5, externalId: judgedAs }]);
  assert.deepEqual(
    [approved.logs[0]?.inheritedFrom, approved.logs[0]?.model, approved.logs[0]?.costUsd],
    ["old", null, 0],
  );
  assert.equal(first.logs[0]?.inheritedFrom, null);

  const handed = setup({ checksAt: { old: [prior("success", 3), prior("action_required", 4)] } });
  assert.deepEqual(await processJob(pushed, handed.deps), { verdict: "needs_human", costUsd: 0 });
  assert.deepEqual(handed.reviewed, []);
  assert.deepEqual(handed.events, ["start", "finish", "dismiss"]);
  assert.equal(handed.comments.length, 1);

  const observed = setup({ checksAt: { old: [prior("neutral")] } });
  assert.deepEqual(await processJob(pushed, observed.deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(observed.reviewed, ["o/r"]);
});

test("a repeated push carries the verdict over from the same commit before the one it replaced", async () => {
  const first = setup();
  await processJob(job, first.deps);
  const external_id = first.finishedAs[0]?.externalId as string;
  const prior: CheckRun = { id: 3, status: "completed", external_id, conclusion: "success", summary: "ok" };
  const repeated = setup({ checks: [prior] });
  const pushed = { ...job, rerun: true, carryFrom: ["head", "old"] };
  assert.deepEqual(await processJob(pushed, repeated.deps), { verdict: "approve", costUsd: 0 });
  assert.deepEqual(repeated.asked, ["head", "head"]);
  assert.equal(repeated.logs[0]?.inheritedFrom, "head");
});

test("a verdict is not carried over when what was judged differs, or when the delivery is not a push", async () => {
  const first = setup();
  await processJob(job, first.deps);
  const judgedAs = first.finishedAs[0]?.externalId as string;
  const prior: CheckRun = { id: 3, status: "completed", external_id: judgedAs, conclusion: "success", summary: "ok" };
  const pushed = { ...job, rerun: true, carryFrom: ["head", "old"] };

  const retitled = setup({ checksAt: { old: [prior] }, pr: { title: "another" } });
  assert.deepEqual(await processJob(pushed, retitled.deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(retitled.reviewed, ["o/r"]);

  const shifted = { model: "claude-testm", effort: "edium" };
  for (const change of [{ model: "claude-next" }, { effort: "high" }, { version: "v2" }, shifted]) {
    const changed = setup({ checksAt: { old: [prior] } });
    Object.assign(changed.deps, change);
    await processJob(pushed, changed.deps);
    assert.deepEqual(changed.reviewed, ["o/r"], JSON.stringify(change));
  }

  const opened = setup({ checksAt: { old: [prior] } });
  assert.deepEqual(await processJob(job, opened.deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(opened.asked, ["head"]);
});

test("the kill switch stops the gate without calling the model", async () => {
  const asked: string[] = [];
  const off = setup({
    gateSwitch: async (repository) => {
      asked.push(repository);
      return "off";
    },
  });
  assert.deepEqual(await processJob(job, off.deps), { verdict: "needs_human", costUsd: 0 });
  assert.deepEqual(off.reviewed, []);
  assert.deepEqual(asked, ["o/r"]);
  assert.deepEqual(off.events, ["start", "finish", "dismiss"]);
  assert.equal(off.finished[0]?.conclusion, "action_required");
  assert.equal(
    off.finished[0]?.summary,
    [
      "gate を止めているので判定していない（kill switch）。人がレビューする。",
      "",
      "### 判定の記録",
      "- 判定したコミット: `head`",
      "- base: `main`（設定は読んでいない）",
      "- 機械のチェックで見たルール: なし",
      "- Claude が見たルール: なし（Claude は呼んでいない）",
      "- approve-gate のバージョン: `v1`",
    ].join("\n"),
  );
  assert.deepEqual([off.logs[0]?.configSha, off.logs[0]?.model], [null, null]);
  assert.equal(off.comments.length, 1);
  assert.equal(off.logs[0]?.switch, "off");
  assert.deepEqual(off.logs[0]?.rules, []);
  assert.deepEqual(off.logs[0]?.reasons, ["kill-switch"]);
  assert.deepEqual(off.logs[0]?.cleared, []);
  assert.equal(off.logs[0]?.mode, "enforce");
});

test("the switch can force observe mode on every repository", async () => {
  const { deps, events, finished, logs, reviewed } = setup({ gateSwitch: async () => "observe" });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(reviewed, ["o/r"]);
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.equal(finished[0]?.conclusion, "neutral");
  assert.deepEqual([logs[0]?.switch, logs[0]?.mode], ["observe", "observe"]);
});

test("a switch that cannot be read hands the PR to a human", async () => {
  const { deps, finished, reviewed, logs } = setup({
    gateSwitch: async () => {
      throw new Error("switch unreadable");
    },
  });
  assert.deepEqual(await processJob(job, deps), { error: "switch unreadable" });
  assert.deepEqual(reviewed, []);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.deepEqual(
    logs.map((entry) => [entry.event, entry.switch, entry.reasons]),
    [
      ["error", undefined, undefined],
      ["verdict", null, ["error"]],
    ],
  );
});

test("an error is counted as a verdict only once its check run is closed", async () => {
  const { deps, logs } = setup({ review: () => fail("down") });
  const github = await deps.github(job);
  github.finishCheck = () => fail("checks down");
  await assert.rejects(processJob(job, deps), /checks down/);
  assert.deepEqual(
    logs.map((entry) => entry.event),
    ["error"],
  );
});

test("skips are logged with their reason", async () => {
  const { deps, logs } = setup({ checks: [judged] });
  await processJob(job, deps);
  assert.deepEqual(logs, [
    { event: "skipped", repository: "o/r", number: 1, headSha: "head", reason: "already-reviewed" },
  ]);
});

test("a verdict other than approve dismisses the gate's earlier approvals", async () => {
  const { deps, events, dismissals, logs } = setup({
    approvals: [31, 32],
    review: async () => ({
      summary: "",
      findings: [],
      needsHumanReason: "unclear",
      cleared: [],
      costUsd: 0,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  await processJob({ ...job, rerun: true }, deps);
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.deepEqual(dismissals, [
    {
      marker: "<!-- approve-gate -->",
      message: "approve-gate: head の判定が「人に委ねる」になったので、approve-gate の承認を取り下げる。",
    },
  ]);
  assert.deepEqual(logs[0], { event: "dismissed", repository: "o/r", number: 1, headSha: "head", reviews: [31, 32] });
});

test("nothing is logged when there was no approval to dismiss, and an approval dismisses nothing", async () => {
  const human = setup({
    review: async () => ({
      summary: "",
      findings: [],
      needsHumanReason: "x",
      cleared: [],
      costUsd: 0,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  await processJob(job, human.deps);
  assert.ok(!human.logs.some((l) => l.event === "dismissed"));
  const clean = setup({ approvals: [1] });
  await processJob(job, clean.deps);
  assert.deepEqual(clean.dismissals, []);
});

test("a failed dismissal is logged and does not change the check run", async () => {
  const { deps, finished, logs } = setup({
    failDismiss: true,
    review: async () => ({
      summary: "",
      findings: [],
      needsHumanReason: "x",
      cleared: [],
      costUsd: 0,
      usage: NO_USAGE,
      model: "claude-test",
    }),
  });
  assert.deepEqual(await processJob(job, deps), { verdict: "needs_human", costUsd: 0 });
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.match(String(logs.find((l) => l.event === "dismiss-error")?.error), /dismiss failed/);
});

test("a draft also dismisses earlier approvals", async () => {
  const { deps, events } = setup({ pr: { draft: true } });
  await processJob(job, deps);
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
});

test("merged PRs are logged with the PR they revert, without calling GitHub", async () => {
  const { deps, logs, events } = setup();
  const merged = (number: number, body: string) => ({
    messageId: `m${number}`,
    body: JSON.stringify({
      action: "closed",
      repository: { name: "r", owner: { login: "o" } },
      installation: { id: 7 },
      pull_request: { number, merged: true, merge_commit_sha: `c${number}`, body, head: { sha: "h" } },
    }),
  });
  assert.deepEqual(await processRecords([merged(2, "Reverts o/r#1")], deps), []);
  assert.deepEqual(events, []);
  assert.deepEqual(logs, [{ event: "merged", repository: "o/r", number: 2, mergeCommitSha: "c2", revertOf: 1 }]);
});

const rerequested = (checks: Record<string, unknown>) => ({
  messageId: "m1",
  body: JSON.stringify({
    action: "rerequested",
    repository: { name: "r", owner: { login: "o" } },
    installation: { id: 7 },
    ...checks,
  }),
});

test("a re-run from a fork is judged for the open PR whose head is that commit", async () => {
  for (const checks of [
    { check_run: { name: "approve-gate", head_sha: "head", pull_requests: [] } },
    { check_suite: { head_sha: "head", pull_requests: [] } },
  ]) {
    const { deps, logs, events, targets } = setup({ pullsWithHead: [1, 9], checks: [judged] });
    assert.deepEqual(await processRecords([rerequested(checks)], deps), []);
    const rerequest = { owner: "o", repo: "r", installationId: 7, headSha: "head", rerun: true, carryFrom: [] };
    assert.deepEqual(targets, [rerequest, { ...rerequest, number: 1 }]);
    assert.deepEqual(events.slice(0, 2), ["start", "finish"]);
    const verdict = logs.find((entry) => entry.event === "verdict");
    assert.equal(verdict?.number, 1);
    assert.equal(verdict?.rerun, true);
  }
});

test("a re-run for a commit that no open PR has as its head is ignored", async () => {
  const { deps, logs, events } = setup({ pullsWithHead: [] });
  const record = rerequested({ check_suite: { head_sha: "gone", pull_requests: [] } });
  assert.deepEqual(await processRecords([record], deps), []);
  assert.deepEqual(events, []);
  assert.deepEqual(logs, [
    { event: "ignored", messageId: "m1", repository: "o/r", headSha: "gone", reason: "no-pull-request" },
  ]);
});

test("a re-run that names its PR is not looked up", async () => {
  const { deps, targets, logs } = setup({ pullsWithHead: [1, 9] });
  const record = rerequested({ check_suite: { head_sha: "head", pull_requests: [{ number: 1 }] } });
  assert.deepEqual(await processRecords([record], deps), []);
  assert.equal(targets.length, 1);
  assert.equal(logs.find((entry) => entry.event === "verdict")?.number, 1);
});

const mergeGroup = {
  messageId: "m1",
  body: JSON.stringify({
    action: "checks_requested",
    repository: { name: "r", owner: { login: "o" } },
    installation: { id: 7 },
    merge_group: { head_sha: "queue" },
  }),
};

test("a merge group passes without being judged", async () => {
  const { deps, logs, events, finished, finishedAs, started, startedOn, targets, reviewed, asked } = setup({
    pullsWithHead: [],
    gateSwitch: async () => assert.fail("the switch is not read"),
  });
  assert.deepEqual(await processRecords([mergeGroup], deps), []);
  assert.deepEqual(targets, [{ owner: "o", repo: "r", installationId: 7, headSha: "queue" }]);
  assert.deepEqual(events, ["start", "finish"]);
  assert.deepEqual(asked, ["queue"]);
  assert.deepEqual(started, ["merge-group"]);
  assert.deepEqual(startedOn, ["queue"]);
  assert.deepEqual(finishedAs, [{ id: 5, externalId: null }]);
  assert.deepEqual(finished, [
    {
      verdict: "approve",
      conclusion: "success",
      title: "merge queue は判定しない",
      summary:
        "merge queue が作ったコミットなので判定していない。queue に入った PR は、それぞれの PR で判定を終えている。",
      annotations: [],
    },
  ]);
  assert.deepEqual(reviewed, []);
  assert.deepEqual(logs, [{ event: "merge-group", repository: "o/r", headSha: "queue" }]);
});

test("a merge group whose commit is the head of an open PR is not passed", async () => {
  const { deps, logs, events, asked } = setup({ pullsWithHead: [3] });
  assert.deepEqual(await processRecords([mergeGroup], deps), []);
  assert.deepEqual(events, []);
  assert.deepEqual(asked, []);
  assert.deepEqual(logs, [
    { event: "ignored", repository: "o/r", headSha: "queue", reason: "merge-group-is-pull-head", pulls: [3] },
  ]);
});

test("a merge group delivered again keeps its check run, and one left open is closed", async () => {
  const passed: CheckRun = { id: 8, status: "completed", external_id: "merge-group", conclusion: "success" };
  const again = setup({ pullsWithHead: [], checks: [passed] });
  assert.deepEqual(await processRecords([mergeGroup], again.deps), []);
  assert.deepEqual(again.events, []);
  assert.deepEqual(again.logs, [{ event: "merge-group", repository: "o/r", headSha: "queue" }]);

  const open = setup({ pullsWithHead: [], checks: [{ ...passed, status: "in_progress", conclusion: null }] });
  assert.deepEqual(await processRecords([mergeGroup], open.deps), []);
  assert.deepEqual(open.events, ["finish"]);
  assert.deepEqual(open.finishedAs, [{ id: 8, externalId: null }]);

  const other = setup({
    pullsWithHead: [],
    checks: [passed, { id: 12, status: "completed", external_id: "judged:1:main", conclusion: "action_required" }],
  });
  assert.deepEqual(await processRecords([mergeGroup], other.deps), []);
  assert.deepEqual(other.events, ["start", "finish"]);
  assert.deepEqual(other.finishedAs, [{ id: 5, externalId: null }]);

  const started = setup({
    pullsWithHead: [],
    checks: [{ id: 12, status: "in_progress", external_id: "started:1:main", conclusion: null }],
  });
  assert.deepEqual(await processRecords([mergeGroup], started.deps), []);
  assert.deepEqual(started.events, ["start", "finish"]);
});

test("a merge group from an owner outside the allowlist is ignored", async () => {
  const { deps, events, logs } = setup({ pullsWithHead: [], allowedOwners: ["someone"] });
  assert.deepEqual(await processRecords([mergeGroup], deps), []);
  assert.deepEqual(events, []);
  assert.equal(logs[0]?.reason, "owner-not-allowed");
});

test("a delivery that fails is logged with its message id", async () => {
  const { deps, logs } = setup();
  assert.deepEqual(await processRecords([{ messageId: "x", body: "{" }], deps), ["x"]);
  assert.equal(logs[0]?.event, "delivery-error");
  assert.equal(logs[0]?.messageId, "x");
});

test("a thrown value that is not an Error is still reported", async () => {
  const { deps, finished } = setup({
    gateSwitch: async () => {
      throw "plain";
    },
  });
  assert.deepEqual(await processJob(job, deps), { error: "plain" });
  assert.match(finished[0]?.summary ?? "", /gate がエラーで止まった: plain/);
});

const unclear = async () => ({
  summary: "",
  findings: [],
  needsHumanReason: "unclear",
  cleared: [],
  costUsd: 0,
  usage: NO_USAGE,
  model: "claude-test",
});

test("a PR that moved while it was judged gets its check run closed and nothing else", async () => {
  for (const [later, reason] of [
    [{ head: { sha: "newer", ref: "feature", repo: null } }, "head"],
    [{ base: { ref: "release", sha: "base", repo: { full_name: "o/r" } } }, "base"],
    [{ state: "closed" }, "closed"],
  ] as const) {
    const approved = setup({ later, existingComment: 11 });
    assert.deepEqual(await processJob(job, approved.deps), { verdict: "approve", costUsd: 0.2 });
    assert.deepEqual(approved.events, ["start", "finish"]);
    assert.deepEqual(approved.comments, []);
    assert.deepEqual(approved.logs[0], { event: "stale", repository: "o/r", number: 1, headSha: "head", reason });
    assert.equal(approved.logs[1]?.event, "verdict");

    const human = setup({ later, review: unclear });
    assert.deepEqual(await processJob(job, human.deps), { verdict: "needs_human", costUsd: 0 });
    assert.deepEqual(human.events, ["start", "finish"]);
    assert.deepEqual(human.comments, []);

    const failed = setup({ later, review: () => fail("down") });
    assert.deepEqual(await processJob(job, failed.deps), { error: "down" });
    assert.deepEqual(failed.events, ["start", "finish"]);
    assert.deepEqual(failed.comments, []);
    assert.deepEqual(failed.logs.at(-2), { event: "stale", repository: "o/r", number: 1, headSha: "head", reason });
    assert.deepEqual([failed.logs.at(-1)?.event, failed.logs.at(-1)?.reasons], ["verdict", ["error"]]);
  }
});

test("when the PR cannot be read again, the check run stands and the PR is left alone", async () => {
  const { deps, events, comments, logs, finished } = setup({ failRecheck: true, review: unclear });
  assert.deepEqual(await processJob(job, deps), { verdict: "needs_human", costUsd: 0 });
  assert.deepEqual(events, ["start", "finish"]);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.deepEqual(comments, []);
  assert.deepEqual(logs[0], {
    event: "recheck-error",
    repository: "o/r",
    number: 1,
    headSha: "head",
    error: "Error: pulls down",
  });
});

test("the review is given the deadline of the invocation", async () => {
  const { deps, deadlines } = setup();
  await processJob(job, deps, { receiveCount: 1, deadline: 123_456 });
  assert.deepEqual(deadlines, [123_456]);
});

test("a transient failure leaves the check run open for the next delivery", async () => {
  const busy = new TransientError("529 overloaded");
  for (const receiveCount of [1, MAX_RECEIVES - 1]) {
    const { deps, events, logs, comments } = setup({ review: () => Promise.reject(busy) });
    await assert.rejects(processJob(job, deps, { ...FIRST, receiveCount }), busy);
    assert.deepEqual(events, ["start"]);
    assert.deepEqual(comments, []);
    assert.deepEqual(logs, [
      { event: "retry", repository: "o/r", number: 1, headSha: "head", receiveCount, error: "529 overloaded" },
    ]);
  }
});

test("a transient failure on the last delivery hands the PR to a human", async () => {
  assert.equal(MAX_RECEIVES, 3);
  const { deps, events, finished, logs } = setup({
    review: () => Promise.reject(new TransientError("529 overloaded")),
  });
  assert.deepEqual(await processJob(job, deps, { ...FIRST, receiveCount: MAX_RECEIVES }), {
    error: "529 overloaded",
  });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.match(finished[0]?.summary ?? "", /gate がエラーで止まった: 529 overloaded/);
  assert.equal(logs[0]?.event, "error");
});

const opened = (messageId: string, receives?: string): SqsRecord => ({
  messageId,
  body: JSON.stringify({
    installation: { id: 7 },
    repository: { name: "r", owner: { login: "o" } },
    action: "opened",
    pull_request: { number: 1, head: { sha: "head" } },
  }),
  ...(receives === undefined ? {} : { attributes: { ApproximateReceiveCount: receives } }),
});

test("the receive count of the SQS record decides whether a transient failure is retried", async () => {
  const busy = () => Promise.reject(new TransientError("busy"));
  const first = setup({ review: busy });
  assert.deepEqual(await processRecords([opened("a")], first.deps), ["a"]);
  assert.deepEqual(
    first.logs.map((l) => [l.event, l.receiveCount ?? l.error]),
    [
      ["retry", 1],
      ["delivery-error", "Error: busy"],
    ],
  );
  const second = setup({ review: busy });
  assert.deepEqual(await processRecords([opened("a", "2")], second.deps), ["a"]);
  assert.equal(second.logs[0]?.receiveCount, 2);
  const last = setup({ review: busy });
  assert.deepEqual(await processRecords([opened("a", "3")], last.deps), []);
  assert.equal(last.finished[0]?.conclusion, "action_required");
  const bare: SqsRecord = { ...opened("a"), attributes: {} };
  const unknown = setup({ review: busy });
  assert.deepEqual(await processRecords([bare], unknown.deps), ["a"]);
  assert.equal(unknown.logs[0]?.receiveCount, 1);
});

test("records that cannot finish before the deadline are returned to the queue untouched", async () => {
  assert.equal(MIN_JOB_MS, 60_000);
  const at = (now: number) => {
    const fakes = setup();
    return { ...fakes, deps: { ...fakes.deps, now: () => now } };
  };
  const enough = at(5000);
  assert.deepEqual(await processRecords([opened("a"), opened("b")], enough.deps, 5000 + MIN_JOB_MS), []);
  assert.deepEqual(enough.events, ["start", "finish", "approve head", "start", "finish", "approve head"]);

  const short = at(5000);
  assert.deepEqual(await processRecords([opened("a"), opened("b"), opened("c")], short.deps, 5000 + MIN_JOB_MS - 1), [
    "b",
    "c",
  ]);
  assert.deepEqual(short.events, ["start", "finish", "approve head"]);
  assert.deepEqual(
    short.logs.filter((l) => l.event === "deferred"),
    [
      { event: "deferred", messageId: "b" },
      { event: "deferred", messageId: "c" },
    ],
  );

  const late = at(5000);
  assert.deepEqual(await processRecords([opened("a")], late.deps, 0), []);
  assert.deepEqual(late.events, ["start", "finish", "approve head"]);
});

const CI_RULE = `rules:
  - id: plan
    severity: human
    check: ci-result
    with: { workflow: .github/workflows/ci.yml, jobs: ["plan-*"], title: plan-result }
`;
const ciJob: Job = { ...job, rerun: true, carryFrom: ["head"], workflow: ".github/workflows/ci.yml" };

test("a PR whose rules need the CI waits with the check in progress and gives up the old approval", async () => {
  const { deps, events, finished, comments, logs, dismissals, reviewed, ciAsked } = setup({ config: CI_RULE });
  assert.deepEqual(await processJob(job, deps), { waitingFor: ".github/workflows/ci.yml" });
  assert.deepEqual(ciAsked, [".github/workflows/ci.yml head"]);
  assert.deepEqual(events, ["start", "dismiss"]);
  assert.match(dismissals[0]?.message ?? "", /「CI の完了待ち」/);
  assert.deepEqual([finished, comments, reviewed], [[], [], []]);
  assert.deepEqual(logs, [
    { event: "waiting", repository: "o/r", number: 1, headSha: "head", workflow: ".github/workflows/ci.yml" },
  ]);
});

test("the end of the CI picks up the waiting check and judges with what the jobs reported", async () => {
  const { deps, started, finishedAs, finished, ciAsked } = setup({
    config: CI_RULE,
    checks: [{ id: 9, status: "in_progress", external_id: "started:1:main" }],
    ciJobs: [{ id: 31, name: "plan-aws", conclusion: "success" }],
    annotations: [{ title: "plan-result", message: '{"version":1,"hasChanges":false,"risk":"LOW","reasons":[]}' }],
  });
  assert.deepEqual(await processJob(ciJob, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(started, []);
  assert.equal(finishedAs[0]?.id, 9);
  assert.match(finishedAs[0]?.externalId ?? "", /^judged:1:main:[0-9a-f]{32}\.[0-9a-f]{8}$/);
  assert.equal(finished[0]?.conclusion, "success");
  assert.deepEqual(ciAsked, [".github/workflows/ci.yml head", "job 31"]);
});

test("a skipped delivery gives up the approval an interrupted verdict left behind", async () => {
  const settled = async (delivery: Job, latest: Partial<CheckRun>, pr: Partial<PullRequest> = {}) => {
    const { deps, events } = setup({ checks: [{ ...judged, ...latest }], pr });
    assert.ok("skipped" in (await processJob(delivery, deps)));
    return events;
  };
  const { deps, dismissals } = setup({ checks: [{ ...judged, conclusion: "action_required" }] });
  await processJob(job, deps);
  assert.match(dismissals[0]?.message ?? "", /「人に委ねる」/);
  assert.deepEqual(await settled(ciJob, { conclusion: "action_required" }), ["dismiss"]);
  assert.deepEqual(await settled(job, { conclusion: "action_required" }), ["dismiss"]);
  assert.deepEqual(await settled(job, { conclusion: "neutral" }), ["dismiss"]);
  assert.deepEqual(await settled(job, { conclusion: "success" }), []);
  assert.deepEqual(await settled(ciJob, { conclusion: "success" }), []);
  assert.deepEqual(await settled(ciJob, { status: "in_progress", conclusion: null }), []);
  assert.deepEqual(await settled(job, { conclusion: "action_required" }, { state: "closed" }), []);
  assert.deepEqual(await settled({ ...job, headSha: "old" }, { conclusion: "action_required" }), []);
});

test("the end of a CI the verdict did not use is skipped", async () => {
  const { deps, events } = setup({ checks: [judged] });
  assert.deepEqual(await processJob(ciJob, deps), { skipped: "ci-unused" });
  assert.deepEqual(events, []);
});
