import assert from "node:assert/strict";
import { test } from "node:test";
import { type GateDeps, runGate } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import type { Rule } from "./rules.ts";
import type { ChangedFile } from "./verdict.ts";

const standard: Rule[] = [
  { id: "s", title: "S", severity: "blocking", locked: true, body: "", source: "standard" },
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
    severity: "blocking",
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
];

interface Options {
  pr?: Partial<PullRequest>;
  changed?: ChangedFile[];
  config?: string | null;
}

function setup(options: Options = {}) {
  const calls = { review: 0, configRef: "", reviewedRules: [] as string[] };
  const pr: PullRequest = {
    number: 1,
    title: "t",
    body: null,
    draft: false,
    state: "open",
    user: { login: "a" },
    head: { sha: "head" },
    base: { ref: "main", sha: "base" },
    ...options.pr,
  };
  const deps: GateDeps = {
    files: async () => options.changed ?? [{ filename: "a.ts", additions: 1, deletions: 1, patch: "+x" }],
    fileAt: async (_path, ref) => {
      calls.configRef = ref;
      return options.config ?? null;
    },
    standardRules: (set) => (set === "standard" ? standard : null),
    review: async (rules) => {
      calls.review++;
      calls.reviewedRules = rules.map((rule) => rule.id);
      return { summary: "ok", findings: [], needsHumanReason: null, costUsd: 0.1 };
    },
  };
  return { pr, deps, calls };
}

test("clean PR is approved, reads config from base and reports its cost", async () => {
  const { pr, deps, calls } = setup();
  const result = await runGate("o/r", pr, deps);
  assert.equal(result.outcome.conclusion, "success");
  assert.equal(result.costUsd, 0.1);
  assert.equal(calls.configRef, "base");
});

test("draft PRs are not reviewed", async () => {
  const { pr, deps, calls } = setup({ pr: { draft: true } });
  assert.equal((await runGate("o/r", pr, deps)).outcome.conclusion, "neutral");
  assert.equal(calls.review, 0);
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

test("a blocking check rejects without calling the model", async () => {
  const { pr, deps, calls } = setup({
    changed: [{ filename: "k.pem", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+-----BEGIN PRIVATE KEY-----" }],
  });
  const { outcome, costUsd } = await runGate("o/r", pr, deps);
  assert.equal(outcome.verdict, "reject");
  assert.deepEqual(
    outcome.annotations.map((a) => [a.path, a.start_line]),
    [["k.pem", 1]],
  );
  assert.equal(calls.review, 0);
  assert.equal(costUsd, 0);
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
  const { pr, deps } = setup({ config: "extends: nope\n" });
  assert.match((await runGate("o/r", pr, deps)).outcome.summary, /nope/);
});
