import assert from "node:assert/strict";
import { test } from "node:test";
import type { CiJob, LabelEvent } from "./checks/checker.ts";
import type { Prior } from "./delivery.ts";
import { type GateDeps, runGate } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import { NO_USAGE, type PullRequestContext, type ReviewResult } from "./review.ts";
import type { Rule } from "./rules.ts";
import type { ChangedFile } from "./verdict.ts";

const standard: Rule[] = [
  { id: "s", title: "S", severity: "human", locked: true, body: "", source: "standard" },
  {
    id: "complete-diff",
    title: "C",
    severity: "human",
    locked: true,
    body: "",
    source: "standard",
    check: { name: "complete-diff", params: {} },
  },
  {
    id: "diff-size",
    title: "D",
    severity: "human",
    locked: false,
    body: "",
    source: "standard",
    check: { name: "max-changed-lines", params: { max: 100 } },
  },
  {
    id: "gate-config-change",
    title: "G",
    severity: "human",
    locked: true,
    body: "",
    source: "standard",
    check: { name: "changed-paths", params: { paths: [".github/approve-gate.yml"] } },
  },
  {
    id: "key",
    title: "K",
    severity: "human",
    locked: true,
    body: "",
    source: "standard",
    check: { name: "added-pattern", params: { patterns: ["PRIVATE KEY"] } },
  },
  {
    id: "todo",
    title: "T",
    severity: "warning",
    locked: false,
    body: "",
    source: "standard",
    check: { name: "added-pattern", params: { patterns: ["TODO"] } },
  },
  {
    id: "shared-head",
    title: "H",
    severity: "human",
    locked: true,
    body: "",
    source: "standard",
    check: { name: "shared-head", params: {} },
  },
];

interface Options {
  pr?: Partial<PullRequest>;
  changed?: ChangedFile[];
  config?: string | null;
  standardRules?: GateDeps["standardRules"];
  sharedWith?: number[];
  labelEvents?: LabelEvent[];
  reviewer?: string;
  prior?: Prior & { from: string };
  ci?: Record<string, Omit<CiJob, "workflow">[]>;
}

function setup(options: Options = {}) {
  const calls = {
    review: 0,
    configRef: "",
    tipOf: "",
    fingerprints: [] as string[],
    ci: [] as string[],
    annotations: [] as number[],
    reviewedRules: [] as string[],
    body: "",
    context: null as PullRequestContext | null,
  };
  const pr: PullRequest = {
    number: 1,
    title: "t",
    body: null,
    draft: false,
    state: "open",
    user: { login: "a", type: "User" },
    head: { sha: "head", ref: "feature", repo: { full_name: "o/r" } },
    base: { ref: "main", sha: "base", repo: { full_name: "o/r" } },
    labels: [],
    changed_files: 1,
    ...options.pr,
  };
  const deps: GateDeps = {
    files: async () => options.changed ?? [{ filename: "a.ts", additions: 1, deletions: 1, patch: "+x" }],
    sharedWith: async () => options.sharedWith ?? [],
    labelEvents: async () => options.labelEvents ?? [],
    ciJobs: async (workflow) => {
      calls.ci.push(workflow);
      return options.ci?.[workflow]?.map(({ results: _, ...ciJob }, id) => ({ id, ...ciJob })) ?? null;
    },
    annotations: async (id) => {
      calls.annotations.push(id);
      return Object.values(options.ci ?? {}).flat()[id]?.results ?? [];
    },
    reviewer: options.reviewer ?? "claude-test medium v1",
    inherit: async (fingerprint) => {
      calls.fingerprints.push(fingerprint);
      return options.prior ?? null;
    },
    tip: async (branch) => {
      calls.tipOf = branch;
      return "tip-of-base";
    },
    fileAt: async (_path, ref) => {
      calls.configRef = ref;
      return options.config ?? null;
    },
    standardRules: options.standardRules ?? ((set) => (set === "standard" ? standard : null)),
    review: async (rules, context) => {
      calls.review++;
      calls.body = context.body;
      calls.context = context;
      calls.reviewedRules = rules.map((rule) => rule.id);
      return {
        summary: "ok",
        findings: [],
        needsHumanReason: null,
        cleared: [],
        costUsd: 0.1,
        usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3 },
        model: "claude-test",
      };
    },
  };
  return { pr, deps, calls };
}

test("clean PR is approved, reads config from the tip of the base branch and reports its cost", async () => {
  const { pr, deps, calls } = setup();
  const result = await runGate("o/r", pr, deps);
  assert.equal(result.outcome.conclusion, "success");
  assert.equal(result.outcome.summary, "ok");
  assert.equal(result.costUsd, 0.1);
  assert.deepEqual(result.usage, { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3 });
  assert.deepEqual(result.reasons, []);
  assert.equal(result.judged, true);
  assert.equal(calls.tipOf, "main");
  assert.equal(calls.configRef, "tip-of-base");
  assert.equal(result.configSha, "tip-of-base");
  assert.equal(calls.body, "");
});

test("draft PRs are not reviewed", async () => {
  const { pr, deps, calls } = setup({ pr: { draft: true } });
  assert.deepEqual(await runGate("o/r", pr, deps), {
    reasons: ["draft"],
    costUsd: 0,
    usage: NO_USAGE,
    mode: "enforce",
    rules: [],
    cleared: [],
    judged: false,
    configSha: null,
    checked: [],
    reviewed: [],
    skipped: [],
    model: null,
    fingerprint: null,
    inheritedFrom: null,
    waitingFor: null,
    outcome: {
      verdict: "needs_human",
      conclusion: "action_required",
      title: "draft は判定しない",
      summary: "Ready for review にすると判定する。",
      annotations: [],
    },
  });
  assert.equal(calls.review, 0);
  assert.equal(calls.tipOf, "");
});

test("the model only judges rules without a check", async () => {
  const { pr, deps, calls } = setup();
  await runGate("o/r", pr, deps);
  assert.deepEqual(calls.reviewedRules, ["s"]);
});

test("oversized diffs go to a human without calling the model, and repos can raise the limit", async () => {
  const big = [{ filename: "a.ts", additions: 150, deletions: 0, patch: "+x" }];
  const limited = setup({ changed: big });
  assert.equal((await runGate("o/r", limited.pr, limited.deps)).outcome.conclusion, "action_required");
  assert.equal(limited.calls.review, 0);

  const raised = setup({ changed: big, config: "override:\n  diff-size:\n    with:\n      max: 200\n" });
  assert.equal((await runGate("o/r", raised.pr, raised.deps)).outcome.conclusion, "success");
  assert.equal(raised.calls.review, 1);
});

test("changing the gate config always needs a human, even when disabled", async () => {
  const { pr, deps } = setup({
    changed: [{ filename: ".github/approve-gate.yml", additions: 1, deletions: 0 }],
    config: "disable: [gate-config-change]\n",
  });
  assert.equal((await runGate("o/r", pr, deps)).outcome.verdict, "needs_human");
});

test("a check that hands over to a human skips the model", async () => {
  const { pr, deps, calls } = setup({
    changed: [{ filename: "k.pem", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----" }],
  });
  const { outcome, costUsd } = await runGate("o/r", pr, deps);
  assert.equal(outcome.verdict, "needs_human");
  assert.match(outcome.summary, /^機械のチェックで人に委ねることが決まったので、Claude には判定させていない。\n/);
  assert.deepEqual(
    outcome.annotations.map((a) => [a.path, a.start_line]),
    [["k.pem", 1]],
  );
  assert.equal(calls.review, 0);
  assert.equal(costUsd, 0);
});

test("the result records which rules the checks and Claude looked at, and the model that answered", async () => {
  const machine = standard.filter((rule) => rule.check).map((rule) => rule.id);
  const judged = standard.filter((rule) => !rule.check).map((rule) => rule.id);
  assert.ok(machine.length > 0 && judged.length > 0);

  const clean = setup();
  const reviewed = await runGate("o/r", clean.pr, clean.deps);
  assert.deepEqual([reviewed.checked, reviewed.reviewed, reviewed.model], [machine, judged, "claude-test"]);

  const decisive = setup({
    changed: [{ filename: "k.pem", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----" }],
  });
  const handed = await runGate("o/r", decisive.pr, decisive.deps);
  assert.deepEqual([handed.checked, handed.reviewed, handed.model], [machine, [], null]);
});

test("rules whose when does not hold are left out of the checks, the model and the verdict, and are recorded", async () => {
  const config = [
    "rules:",
    "  - id: bot-scope",
    "    severity: human",
    "    when:",
    "      types: [Bot]",
    "    check: changed-paths",
    "    with:",
    "      except: [pnpm-lock.yaml]",
    "  - id: bot-notes",
    "    severity: human",
    "    description: Bot の PR は説明を見る",
    "    when:",
    "      types: [Bot]",
  ].join("\n");
  const human = setup({ config });
  const byHuman = await runGate("o/r", human.pr, human.deps);
  assert.equal(byHuman.outcome.verdict, "approve");
  assert.deepEqual(byHuman.skipped, ["bot-scope", "bot-notes"]);
  assert.equal(byHuman.checked.includes("bot-scope"), false);
  assert.deepEqual(human.calls.reviewedRules, ["s"]);

  const bot = setup({ config, pr: { user: { login: "renovate[bot]", type: "Bot" } } });
  const byBot = await runGate("o/r", bot.pr, bot.deps);
  assert.equal(byBot.outcome.verdict, "needs_human");
  assert.deepEqual(byBot.rules, ["bot-scope"]);
  assert.deepEqual(byBot.skipped, []);
  assert.equal(byBot.checked.includes("bot-scope"), true);

  const lockfile = setup({
    config,
    pr: { user: { login: "renovate[bot]", type: "Bot" } },
    changed: [{ filename: "pnpm-lock.yaml", additions: 1, deletions: 1, patch: "+x" }],
  });
  const inScope = await runGate("o/r", lockfile.pr, lockfile.deps);
  assert.equal(inScope.outcome.verdict, "approve");
  assert.deepEqual(lockfile.calls.reviewedRules, ["s", "bot-notes"]);
});

test("when every rule is left out by its when, the PR goes to a human", async () => {
  const only: Rule[] = [
    { id: "bots", title: "B", severity: "human", locked: true, body: "", source: "standard", when: { types: ["Bot"] } },
  ];
  const { pr, deps, calls } = setup({ standardRules: () => only });
  const result = await runGate("o/r", pr, deps);
  assert.equal(result.outcome.verdict, "needs_human");
  assert.match(result.outcome.summary, /有効なルールが 1 つもない/);
  assert.deepEqual([result.skipped, result.checked, result.reviewed], [["bots"], [], []]);
  assert.equal(calls.review, 0);
});

test("the fingerprint is the same for the same PR, config and reviewer, and changes with any of them", async () => {
  const print = async (options: Options = {}) => {
    const { pr, deps } = setup(options);
    return (await runGate("o/r", pr, deps)).fingerprint as string;
  };
  const base = await print();
  assert.match(base, /^[0-9a-f]{32}$/);
  assert.equal(await print(), base);
  assert.equal(await print({ pr: { head: { sha: "another", ref: "feature", repo: { full_name: "o/r" } } } }), base);

  const different = [
    await print({ pr: { title: "another" } }),
    await print({ pr: { body: "more" } }),
    await print({ pr: { labels: [{ name: "x" }] } }),
    await print({ pr: { user: { login: "b", type: "User" } } }),
    await print({ changed: [{ filename: "a.ts", additions: 1, deletions: 1, patch: "+y" }] }),
    await print({ sharedWith: [2] }),
    await print({ labelEvents: [{ action: "labeled", label: "x", actor: "r", actorType: "User" }] }),
    await print({ config: "disable: [todo]\n" }),
    await print({ config: "mode: observe\n" }),
    await print({ config: "disable: [nope]\n" }),
    await print({ reviewer: "claude-test high v1" }),
  ];
  assert.equal(new Set([base, ...different]).size, different.length + 1);
});

test("a verdict judged on the same fingerprint is carried over instead of calling the model", async () => {
  const fresh = setup();
  const judged = await runGate("o/r", fresh.pr, fresh.deps);
  assert.deepEqual(fresh.calls.fingerprints, [judged.fingerprint]);
  assert.equal(judged.inheritedFrom, null);

  const machine = standard.filter((rule) => rule.check).map((rule) => rule.id);
  const again = setup({ prior: { conclusion: "action_required", summary: "前の要約", from: "old" } });
  assert.deepEqual(await runGate("o/r", again.pr, again.deps), {
    reasons: ["inherited"],
    costUsd: 0,
    usage: NO_USAGE,
    mode: "enforce",
    rules: [],
    cleared: [],
    judged: true,
    configSha: "tip-of-base",
    checked: machine,
    reviewed: [],
    skipped: [],
    model: null,
    fingerprint: judged.fingerprint,
    inheritedFrom: "old",
    waitingFor: null,
    outcome: {
      verdict: "needs_human",
      conclusion: "action_required",
      title: "人に委ねる",
      summary:
        "差分・タイトル・本文・ルールが old のときと同じなので、そのときの判定を引き継いだ。Claude は呼んでいない。\n\n前の要約",
      annotations: [],
    },
  });
  assert.equal(again.calls.review, 0);

  const decisive = setup({
    prior: { conclusion: "success", summary: "ok", from: "old" },
    changed: [{ filename: "k.pem", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----" }],
  });
  const handed = await runGate("o/r", decisive.pr, decisive.deps);
  assert.equal(handed.outcome.verdict, "needs_human");
  assert.deepEqual([handed.inheritedFrom, decisive.calls.fingerprints], [null, []]);
});

test("warning checks do not stop the model and are reported", async () => {
  const { pr, deps, calls } = setup({
    changed: [{ filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -1,0 +1 @@\n+// TODO" }],
  });
  const { outcome } = await runGate("o/r", pr, deps);
  assert.equal(outcome.verdict, "approve");
  assert.equal(calls.review, 1);
  assert.match(outcome.summary, /`todo` a.ts:1/);
});

test("repository rules can use checks", async () => {
  const config = [
    "rules:",
    "  - id: migrations",
    "    severity: human",
    "    check: changed-paths",
    "    with:",
    "      paths: ['db/migrations/**']",
  ].join("\n");
  const { pr, deps } = setup({
    changed: [{ filename: "db/migrations/001.sql", additions: 1, deletions: 0 }],
    config,
  });
  assert.equal((await runGate("o/r", pr, deps)).outcome.verdict, "needs_human");
});

test("unknown extends falls back to standard with a warning", async () => {
  const { pr, deps, calls } = setup({ config: "extends: nope\n" });
  assert.match((await runGate("o/r", pr, deps)).outcome.summary, /nope/);
  assert.deepEqual(calls.reviewedRules, ["s"]);
});

test("without model rules, only the checks decide", async () => {
  const { pr, deps, calls } = setup({
    standardRules: (set) => (set === "standard" ? [] : null),
    config:
      "extends: gone\nrules:\n  - id: migrations\n    severity: human\n    check: changed-paths\n    with:\n      paths: ['db/**']\n",
    pr: { body: "説明" },
  });
  const { outcome, costUsd, judged, cleared } = await runGate("o/r", pr, deps);
  assert.deepEqual(cleared, []);
  assert.equal(outcome.verdict, "approve");
  assert.equal(
    outcome.summary,
    "機械のチェックだけで判定した。\n\n### ルール設定の警告\n- extends: gone という標準ルールはないので standard を使った",
  );
  assert.equal(costUsd, 0);
  assert.equal(judged, true);
  assert.equal(calls.review, 0);
});

test("a PR with no rule at all goes to a human", async () => {
  const { pr, deps, calls } = setup({
    standardRules: (set) => (set === "standard" ? [] : null),
    config: "extends: gone\nmode: observe\n",
  });
  const result = await runGate("o/r", pr, deps);
  assert.match(result.fingerprint ?? "", /^[0-9a-f]{32}$/);
  assert.deepEqual(calls.fingerprints, []);
  assert.deepEqual(result, {
    reasons: ["no-rules"],
    costUsd: 0,
    usage: NO_USAGE,
    mode: "observe",
    rules: [],
    cleared: [],
    judged: true,
    configSha: "tip-of-base",
    checked: [],
    reviewed: [],
    skipped: [],
    model: null,
    fingerprint: result.fingerprint,
    inheritedFrom: null,
    waitingFor: null,
    outcome: {
      verdict: "needs_human",
      conclusion: "action_required",
      title: "人に委ねる",
      summary: [
        "判定していない。",
        "",
        "### 人に委ねる理由",
        "- 有効なルールが 1 つもないので、承認してよいかを確かめられない",
        "",
        "### ルール設定の警告",
        "- extends: gone という標準ルールはないので standard を使った",
      ].join("\n"),
      annotations: [],
    },
  });
  assert.equal(calls.review, 0);
});

test("a standard rule set that cannot be read is an error, not an empty rule set", async () => {
  const missing = setup({ standardRules: () => null });
  await assert.rejects(runGate("o/r", missing.pr, missing.deps), { message: "標準ルール（standard）を読めない" });
  const fallback = setup({ standardRules: () => null, config: "extends: gone\n" });
  await assert.rejects(runGate("o/r", fallback.pr, fallback.deps), { message: "標準ルール（standard）を読めない" });
});

test("a head commit shared with another open PR goes to a human without calling the model", async () => {
  const { pr, deps, calls } = setup({ sharedWith: [7] });
  const result = await runGate("o/r", pr, deps);
  assert.equal(result.outcome.verdict, "needs_human");
  assert.deepEqual(result.rules, ["shared-head"]);
  assert.equal(result.judged, true);
  assert.match(result.outcome.summary, /head のコミットを #7 も使っている/);
  assert.equal(calls.review, 0);
});

test("the PR body is passed to the model", async () => {
  const { pr, deps, calls } = setup({ pr: { body: "説明" } });
  await runGate("o/r", pr, deps);
  assert.equal(calls.body, "説明");
});

test("the author, branch, labels, fork and file count reach the checks and the model", async () => {
  const events: LabelEvent[] = [{ action: "labeled", label: "x", actor: "r", actorType: "User" }];
  const same = setup({ pr: { labels: [{ name: "x" }, { name: "y" }], changed_files: 1 }, labelEvents: events });
  await runGate("o/r", same.pr, same.deps);
  const { files: _files, ...rest } = same.calls.context as PullRequestContext;
  assert.deepEqual(rest, {
    repository: "o/r",
    number: 1,
    title: "t",
    body: "",
    author: "a",
    authorType: "User",
    headRef: "feature",
    fork: false,
    labels: ["x", "y"],
    labelEvents: events,
    baseRef: "main",
    changedFiles: 1,
    sharedWith: [],
    ci: [],
  });

  const forked = setup({ pr: { head: { sha: "head", ref: "f", repo: { full_name: "other/r" } } } });
  await runGate("o/r", forked.pr, forked.deps);
  assert.equal(forked.calls.context?.fork, true);
  assert.deepEqual(forked.calls.context?.ci, []);
  const deleted = setup({ pr: { head: { sha: "head", ref: "f", repo: null } } });
  await runGate("o/r", deleted.pr, deleted.deps);
  assert.equal(deleted.calls.context?.fork, true);
});

test("files GitHub could not show go to a human without calling the model", async () => {
  const truncated = setup({ pr: { changed_files: 3001 } });
  const { outcome } = await runGate("o/r", truncated.pr, truncated.deps);
  assert.equal(outcome.verdict, "needs_human");
  assert.match(outcome.summary, /3001 件あり、GitHub から取れたのは 1 件だけ/);
  assert.equal(truncated.calls.review, 0);

  const noPatch = setup({ changed: [{ filename: "big.json", additions: 50, deletions: 0 }] });
  assert.equal((await runGate("o/r", noPatch.pr, noPatch.deps)).outcome.verdict, "needs_human");
});

test("the mode comes from the base config, whether or not the model is called", async () => {
  const modelCalled = setup({ config: "mode: observe\n" });
  assert.equal((await runGate("o/r", modelCalled.pr, modelCalled.deps)).mode, "observe");
  const checksOnly = setup({
    config: "mode: observe\n",
    changed: [{ filename: "a.ts", additions: 500, deletions: 0 }],
  });
  const result = await runGate("o/r", checksOnly.pr, checksOnly.deps);
  assert.equal(result.mode, "observe");
  assert.equal(checksOnly.calls.review, 0);
  const enforced = setup();
  assert.equal((await runGate("o/r", enforced.pr, enforced.deps)).mode, "enforce");
});

test("the human label hands the PR to a human without calling the model", async () => {
  const { pr, deps, calls } = setup({
    pr: { labels: [{ name: "approve-gate/human" }] },
    standardRules: () => [
      {
        id: "human-requested",
        title: "H",
        severity: "human",
        locked: true,
        body: "",
        source: "standard",
        check: { name: "labels", params: { names: ["approve-gate/human"] } },
      },
      { id: "s", title: "S", severity: "human", locked: true, body: "", source: "standard" },
    ],
  });
  const { outcome } = await runGate("o/r", pr, deps);
  assert.equal(outcome.verdict, "needs_human");
  assert.match(outcome.summary, /ラベル approve-gate\/human が付いている/);
  assert.equal(calls.review, 0);
});

test("the result lists each rule that was hit once, from checks and the model", async () => {
  const { pr, deps } = setup({
    changed: [{ filename: "a.ts", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+// TODO\n+// TODO" }],
  });
  deps.review = async () => ({
    summary: "",
    findings: [
      { rule_id: "s", path: "a.ts", line: 1, message: "m" },
      { rule_id: "s", path: "a.ts", line: 2, message: "m" },
    ],
    needsHumanReason: null,
    cleared: ["other"],
    costUsd: 0,
    usage: NO_USAGE,
    model: "claude-test",
  });
  const judged = await runGate("o/r", pr, deps);
  assert.deepEqual(judged.rules, ["todo", "s"]);
  assert.deepEqual(judged.cleared, ["other"]);
  const checksOnly = setup({ changed: [{ filename: "a.ts", additions: 500, deletions: 0 }] });
  const decided = await runGate("o/r", checksOnly.pr, checksOnly.deps);
  assert.deepEqual(decided.rules, ["complete-diff", "diff-size"]);
  assert.deepEqual(decided.cleared, []);
});

test("the result says what kind of reason hands the PR to a human", async () => {
  const reasons = async (
    review: Partial<ReviewResult>,
    options: Parameters<typeof setup>[0] = {},
  ): Promise<string[]> => {
    const { pr, deps } = setup(options);
    const clean = await deps.review([], {} as never);
    deps.review = async () => ({ ...clean, ...review });
    return (await runGate("o/r", pr, deps)).reasons;
  };
  const hit = { rule_id: "s", path: "a.ts", line: 1, message: "m" };
  const todo = [{ filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -1,0 +1 @@\n+// TODO" }];
  const key = [{ filename: "k.pem", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----" }];

  assert.deepEqual(await reasons({ findings: [hit] }), ["rule"]);
  assert.deepEqual(await reasons({ needsHumanReason: "読めない" }), ["model"]);
  assert.deepEqual(await reasons({ findings: [hit], needsHumanReason: "読めない" }), ["rule", "model"]);
  assert.deepEqual(await reasons({}, { changed: todo }), []);
  assert.deepEqual(await reasons({}, { changed: key }), ["rule"]);
  assert.deepEqual(await reasons({}, { prior: { conclusion: "success", summary: "ok", from: "old" } }), []);
  const machine = standard.filter((rule) => rule.check);
  assert.deepEqual(await reasons({}, { standardRules: () => machine }), []);
});

const PLAN = '{"version":1,"hasChanges":false,"risk":"LOW","reasons":[]}';
const ciRule = (id: string, workflow: string, title = "plan", severity = "human") =>
  `  - { id: ${id}, severity: ${severity}, check: ci-result, with: { workflow: ${workflow}, jobs: ["plan-*"], title: ${title} } }`;
const ciConfig = (...rules: string[]) => ["rules:", ...rules].join("\n");
const planJob = (results = [{ title: "plan", message: PLAN }]) => ({
  name: "plan-aws",
  conclusion: "success",
  results,
});

test("a rule on the CI waits for the workflow before calling the model", async () => {
  const { pr, deps, calls } = setup({ config: ciConfig(ciRule("plan", "ci.yml")) });
  const result = await runGate("o/r", pr, deps);
  assert.deepEqual(result, {
    reasons: [],
    costUsd: 0,
    usage: NO_USAGE,
    mode: "enforce",
    rules: [],
    cleared: [],
    judged: false,
    configSha: result.configSha,
    checked: [],
    reviewed: [],
    skipped: [],
    model: null,
    fingerprint: null,
    inheritedFrom: null,
    waitingFor: "ci.yml",
    outcome: {
      verdict: "needs_human",
      conclusion: "action_required",
      title: "CI の完了待ち",
      summary: "ci.yml の完了を待っている。",
      annotations: [],
    },
  });
  assert.equal(calls.review, 0);
});

test("the CI is not read when another check already hands over, or for a fork", async () => {
  const config = ciConfig(ciRule("plan", "ci.yml"));
  const decided = setup({ config, sharedWith: [7] });
  const result = await runGate("o/r", decided.pr, decided.deps);
  assert.deepEqual([result.waitingFor, result.rules, decided.calls.ci], [null, ["shared-head"], []]);
  assert.ok(!result.checked.includes("plan"));

  const fork = setup({ config, pr: { head: { sha: "head", ref: "f", repo: { full_name: "x/r" } } } });
  const forked = await runGate("o/r", fork.pr, fork.deps);
  assert.deepEqual([forked.waitingFor, forked.rules, fork.calls.ci], [null, ["plan"], []]);
});

test("a warning from another check does not stop the CI from being read", async () => {
  const { pr, deps } = setup({
    config: ciConfig(ciRule("plan", "ci.yml")),
    changed: [{ filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+TODO" }],
  });
  assert.equal((await runGate("o/r", pr, deps)).waitingFor, "ci.yml");
});

test("the results of the CI decide together with the model", async () => {
  const config = ciConfig(ciRule("plan", "ci.yml"), ciRule("again", "ci.yml", "cost"), ciRule("e2e", "e2e.yml"));
  const cost = { title: "cost", message: PLAN };
  const noise = { title: "noise", message: "x" };
  const lint = { name: "lint", conclusion: "success", results: [noise] };
  const ci = {
    "ci.yml": [planJob([{ title: "plan", message: PLAN }, cost, noise]), lint],
    "e2e.yml": [planJob([{ title: "plan", message: PLAN }, cost])],
  };
  const { pr, deps, calls } = setup({ config, ci });
  const result = await runGate("o/r", pr, deps);
  assert.equal(result.outcome.verdict, "approve");
  assert.equal(calls.review, 1);
  assert.deepEqual(calls.ci, ["ci.yml", "e2e.yml"]);
  assert.deepEqual(result.checked.slice(-3), ["plan", "again", "e2e"]);
  assert.match(result.fingerprint ?? "", /^[0-9a-f]{32}(\.[0-9a-f]{8}){2}$/);
  const results = [{ title: "plan", message: PLAN }, cost];
  assert.deepEqual(calls.context?.ci, [
    { workflow: "ci.yml", name: "plan-aws", conclusion: "success", results },
    { workflow: "e2e.yml", name: "plan-aws", conclusion: "success", results: results.slice(0, 1) },
  ]);
});

test("a change reported by the CI hands over without the model, and changes the fingerprint", async () => {
  const config = ciConfig(ciRule("plan", "ci.yml"));
  const run = async (message: string) => {
    const { pr, deps, calls } = setup({ config, ci: { "ci.yml": [planJob([{ title: "plan", message }])] } });
    return { ...(await runGate("o/r", pr, deps)), reviews: calls.review };
  };
  const changed = await run(PLAN.replace("false", "true"));
  assert.deepEqual([changed.outcome.verdict, changed.rules, changed.reviews], ["needs_human", ["plan"], 0]);
  assert.notEqual(changed.fingerprint, (await run(PLAN)).fingerprint);
});

test("only the jobs a rule asks for have their annotations read", async () => {
  const config = ciConfig(ciRule("plan", "ci.yml"));
  const lint = { name: "lint", conclusion: "success", results: [] };
  const skippedJob = { name: "plan-gcp", conclusion: "skipped", results: [] };
  const { pr, deps, calls } = setup({ config, ci: { "ci.yml": [lint, skippedJob, planJob()] } });
  await runGate("o/r", pr, deps);
  assert.deepEqual(calls.annotations, [2]);
});
