import { test } from "node:test";
import assert from "node:assert/strict";
import { runGate, type GateDeps } from "./gate.ts";
import type { PullRequest } from "./github.ts";
import type { Rule } from "./rules.ts";
import type { ChangedFile } from "./verdict.ts";

const standard: Rule[] = [{ id: "s", title: "S", severity: "blocking", locked: true, body: "", source: "standard" }];

interface Options {
  pr?: Partial<PullRequest>;
  changed?: ChangedFile[];
  config?: string | null;
  spent?: number;
}

function setup(options: Options = {}) {
  const calls = { review: 0, recorded: [] as number[], configRef: "" };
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
    pull: async () => pr,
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
    budget: {
      spent: async () => options.spent ?? 0,
      record: async (cost) => {
        calls.recorded.push(cost);
      },
    },
    monthlyLimitUsd: 50,
  };
  return { deps, calls };
}

test("clean PR is approved, reads config from base and records its cost", async () => {
  const { deps, calls } = setup();
  const result = await runGate("o/r", 1, deps);
  assert.equal(result.outcome.conclusion, "success");
  assert.deepEqual(calls.recorded, [0.1]);
  assert.equal(calls.configRef, "base");
});

test("draft PRs are not reviewed", async () => {
  const { deps, calls } = setup({ pr: { draft: true } });
  assert.equal((await runGate("o/r", 1, deps)).outcome.conclusion, "neutral");
  assert.equal(calls.review, 0);
});

test("oversized diffs go to a human without calling the model", async () => {
  const { deps, calls } = setup({ config: "max_diff_lines: 1\n" });
  assert.equal((await runGate("o/r", 1, deps)).outcome.conclusion, "action_required");
  assert.equal(calls.review, 0);
});

test("budget exhaustion goes to a human without calling the model", async () => {
  const { deps, calls } = setup({ spent: 50 });
  assert.equal((await runGate("o/r", 1, deps)).outcome.verdict, "needs_human");
  assert.equal(calls.review, 0);
});

test("changing the gate config always needs a human", async () => {
  const { deps } = setup({ changed: [{ filename: ".github/approve-gate.yml", additions: 1, deletions: 0 }] });
  assert.equal((await runGate("o/r", 1, deps)).outcome.verdict, "needs_human");
});

test("unknown extends falls back to standard with a warning", async () => {
  const { deps } = setup({ config: "extends: nope\n" });
  assert.match((await runGate("o/r", 1, deps)).outcome.summary, /nope/);
});
