import assert from "node:assert/strict";
import { test } from "node:test";
import { type GateDeps, runGate } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import type { Rule } from "./rules.ts";
import type { ChangedFile } from "./verdict.ts";

const standard: Rule[] = [{ id: "s", title: "S", severity: "blocking", locked: true, body: "", source: "standard" }];

interface Options {
  pr?: Partial<PullRequest>;
  changed?: ChangedFile[];
  config?: string | null;
}

function setup(options: Options = {}) {
  const calls = { review: 0, configRef: "" };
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
    review: async () => {
      calls.review++;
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

test("oversized diffs go to a human without calling the model", async () => {
  const { pr, deps, calls } = setup({ config: "max_diff_lines: 1\n" });
  assert.equal((await runGate("o/r", pr, deps)).outcome.conclusion, "action_required");
  assert.equal(calls.review, 0);
});

test("changing the gate config always needs a human", async () => {
  const { pr, deps } = setup({ changed: [{ filename: ".github/approve-gate.yml", additions: 1, deletions: 0 }] });
  assert.equal((await runGate("o/r", pr, deps)).outcome.verdict, "needs_human");
});

test("unknown extends falls back to standard with a warning", async () => {
  const { pr, deps } = setup({ config: "extends: nope\n" });
  assert.match((await runGate("o/r", pr, deps)).outcome.summary, /nope/);
});
