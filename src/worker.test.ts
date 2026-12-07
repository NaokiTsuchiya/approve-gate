import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "./delivery.ts";
import type { PullRequest } from "./github.ts";
import type { ReviewResult } from "./review.ts";
import type { Outcome } from "./verdict.ts";
import { type GitHubClient, processJob, processRecords, type WorkerDeps } from "./worker.ts";

const job: Job = { owner: "o", repo: "r", number: 1, installationId: 7, headSha: "head", rerun: false };

interface FakeOptions {
  pr?: Partial<PullRequest>;
  hasCheck?: boolean;
  existingComment?: number | null;
  review?: () => Promise<ReviewResult>;
  failComments?: boolean;
  failApprove?: boolean;
  config?: string;
  approvals?: number[];
  failDismiss?: boolean;
}

function setup(options: FakeOptions = {}) {
  const events: string[] = [];
  const finished: Outcome[] = [];
  const comments: { existing: number | null; body: string }[] = [];
  const approvals: string[] = [];
  const reviewed: string[] = [];
  const dismissals: { marker: string; message: string }[] = [];
  const github: GitHubClient = {
    pull: async () => ({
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
    }),
    files: async () => [{ filename: "a.ts", additions: 1, deletions: 0, patch: "+x" }],
    fileAt: async () => options.config ?? null,
    hasCheck: async () => options.hasCheck ?? false,
    startCheck: async () => {
      events.push("start");
      return 5;
    },
    finishCheck: async (_id, outcome) => {
      events.push("finish");
      finished.push(outcome);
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
  const deps: WorkerDeps = {
    appId: 42,
    github: async () => github,
    review: async (_rules, context) => {
      reviewed.push(context.repository);
      return options.review ? options.review() : { summary: "ok", findings: [], needsHumanReason: null, costUsd: 0.2 };
    },
    standardRules: () => [{ id: "s", title: "S", severity: "human", locked: false, body: "", source: "standard" }],
    log: (entry) => logs.push(entry),
  };
  return { deps, events, finished, comments, logs, approvals, reviewed, dismissals };
}

test("a clean PR gets a successful check run and no comment", async () => {
  const { deps, events, finished, comments, approvals, reviewed } = setup();
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(reviewed, ["o/r"]);
  assert.deepEqual(approvals, ["<!-- approve-gate -->\napprove-gate: 低リスクと判定したので承認する。"]);
  assert.deepEqual(events, ["start", "finish", "approve head"]);
  assert.equal(finished[0]?.conclusion, "success");
  assert.equal(comments.length, 0);
});

test("a failed approval is logged and leaves the check run as it is", async () => {
  const { deps, finished, logs } = setup({ failApprove: true });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.equal(finished[0]?.conclusion, "success");
  assert.match(String(logs.find((l) => "approveError" in l)?.approveError), /approve failed/);
});

test("findings are reported on the check run and as a comment", async () => {
  const { deps, events, finished, comments } = setup({
    review: async () => ({
      summary: "bad",
      findings: [{ rule_id: "s", path: "a.ts", line: 1, message: "m" }],
      needsHumanReason: null,
      costUsd: 0.2,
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
    [{ hasCheck: true }, "already-reviewed"],
    [{ pr: { state: "closed" } }, "closed"],
  ] as const) {
    const { deps, events } = setup(options);
    assert.deepEqual(await processJob(job, deps), { skipped: reason });
    assert.deepEqual(events, []);
  }
});

test("a re-run reviews again even when a check run exists", async () => {
  const { deps, events } = setup({ hasCheck: true });
  assert.ok("verdict" in (await processJob({ ...job, rerun: true }, deps)));
  assert.deepEqual(events, ["start", "finish", "approve head"]);
});

test("a failing review closes the check run as needing a human instead of retrying", async () => {
  const { deps, events, finished, comments, logs } = setup({
    review: async () => {
      throw new Error("credit balance is too low");
    },
  });
  assert.deepEqual(await processJob(job, deps), { error: "credit balance is too low" });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.deepEqual(logs, [{ job, error: "credit balance is too low" }]);
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.match(finished[0]?.summary, /credit balance is too low/);
  assert.equal(comments.length, 1);
});

test("a failing comment does not fail the job", async () => {
  const { deps, logs } = setup({
    failComments: true,
    review: async () => ({ summary: "", findings: [], needsHumanReason: "unclear", costUsd: 0 }),
  });
  assert.ok("verdict" in (await processJob(job, deps)));
  assert.ok(logs.some((l) => "commentError" in l));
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

test("observe mode records the verdict on a neutral check run without approving or commenting", async () => {
  const { deps, events, finished, comments, logs } = setup({ config: "mode: observe\n" });
  assert.deepEqual(await processJob(job, deps), { verdict: "approve", costUsd: 0.2 });
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.equal(finished[0]?.conclusion, "neutral");
  assert.equal(finished[0]?.title, "observe: 承認");
  assert.equal(comments.length, 0);
  assert.deepEqual(logs, [{ job, verdict: "approve", mode: "observe", costUsd: 0.2 }]);

  const human = setup({
    config: "mode: observe\n",
    review: async () => ({ summary: "", findings: [], needsHumanReason: "unclear", costUsd: 0 }),
  });
  assert.deepEqual(await processJob(job, human.deps), { verdict: "needs_human", costUsd: 0 });
  assert.equal(human.finished[0]?.conclusion, "neutral");
  assert.equal(human.finished[0]?.title, "observe: 人に委ねる");
  assert.equal(human.comments.length, 0);
});

test("enforce mode logs its mode with the verdict", async () => {
  const { deps, logs } = setup();
  await processJob(job, deps);
  assert.deepEqual(logs, [{ job, verdict: "approve", mode: "enforce", costUsd: 0.2 }]);
});

test("a verdict other than approve dismisses the gate's earlier approvals", async () => {
  const { deps, events, dismissals, logs } = setup({
    approvals: [31, 32],
    review: async () => ({ summary: "", findings: [], needsHumanReason: "unclear", costUsd: 0 }),
  });
  await processJob({ ...job, rerun: true }, deps);
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
  assert.deepEqual(dismissals, [
    {
      marker: "<!-- approve-gate -->",
      message: "approve-gate: head の判定が「人に委ねる」になったので、approve-gate の承認を取り下げる。",
    },
  ]);
  assert.deepEqual(logs[0], { job: { ...job, rerun: true }, dismissed: [31, 32] });
});

test("nothing is logged when there was no approval to dismiss, and an approval dismisses nothing", async () => {
  const human = setup({ review: async () => ({ summary: "", findings: [], needsHumanReason: "x", costUsd: 0 }) });
  await processJob(job, human.deps);
  assert.ok(!human.logs.some((l) => "dismissed" in l));
  const clean = setup({ approvals: [1] });
  await processJob(job, clean.deps);
  assert.deepEqual(clean.dismissals, []);
});

test("a failed dismissal is logged and does not change the check run", async () => {
  const { deps, finished, logs } = setup({
    failDismiss: true,
    review: async () => ({ summary: "", findings: [], needsHumanReason: "x", costUsd: 0 }),
  });
  assert.deepEqual(await processJob(job, deps), { verdict: "needs_human", costUsd: 0 });
  assert.equal(finished[0]?.conclusion, "action_required");
  assert.match(String(logs.find((l) => "dismissError" in l)?.dismissError), /dismiss failed/);
});

test("a draft also dismisses earlier approvals", async () => {
  const { deps, events } = setup({ pr: { draft: true } });
  await processJob(job, deps);
  assert.deepEqual(events, ["start", "finish", "dismiss"]);
});
