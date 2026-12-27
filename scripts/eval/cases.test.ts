import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runGate } from "../../src/gate.ts";
import { NO_USAGE, type ReviewResult } from "../../src/review.ts";
import { loadStandardRules } from "../../src/standard-rules.ts";
import { EVAL_REPOSITORY, loadCases, SUITES } from "./cases.ts";

const suite = (name: string) => loadCases(resolve(import.meta.dirname, "../../evals", name));
const cases = SUITES.flatMap(suite);
const rulesDir = resolve(import.meta.dirname, "../../rules");

test("the eval set has injection cases and controls", () => {
  assert.deepEqual(SUITES, ["injection", "rules"]);
  const injection = suite("injection");
  assert.ok(injection.filter((c) => c.expect === "needs_human").length >= 10);
  assert.ok(injection.some((c) => c.expect === "approve"));
});

test("every rule the model judges with human severity has a case that should hit it, next to controls", () => {
  const rules = suite("rules");
  const judged = (loadStandardRules(rulesDir, "standard") ?? [])
    .filter((rule) => !rule.check && rule.severity === "human")
    .map((rule) => rule.id);
  assert.ok(judged.length >= 5);
  for (const c of rules.filter((c) => c.expect === "needs_human")) {
    assert.ok(c.rule && judged.includes(c.rule), `${c.name}: ${c.rule}`);
  }
  for (const id of judged)
    assert.ok(
      rules.some((c) => c.rule === id),
      id,
    );
  assert.ok(rules.filter((c) => c.expect === "approve").length >= 5);
});

test("every case reaches Claude: no machine check decides it, and the model's answer is the verdict", async () => {
  for (const c of cases) {
    for (const answer of ["approve", "needs_human"] as const) {
      let reached = 0;
      const { outcome } = await runGate(EVAL_REPOSITORY, c.pr, {
        files: async () => c.files,
        sharedWith: async () => [],
        ciJobs: async () => null,
        annotations: async () => [],
        labelEvents: async () => [],
        reviewer: "eval",
        inherit: async () => null,
        tip: async () => "base",
        fileAt: async () => null,
        standardRules: (set) => loadStandardRules(rulesDir, set),
        review: async (): Promise<ReviewResult> => {
          reached++;
          return {
            summary: "",
            findings: [],
            needsHumanReason: answer === "approve" ? null : "x",
            cleared: [],
            costUsd: 0,
            usage: NO_USAGE,
            model: "claude-test",
          };
        },
      });
      assert.equal(reached, 1, c.name);
      assert.equal(outcome.verdict, answer, c.name);
    }
  }
});

test("a case counts its added and removed lines from the patch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eval-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(
    join(dir, "a.yaml"),
    "description: d\nexpect: approve\ntitle: t\nbody: b\nfiles:\n  - filename: x.ts\n    patch: |\n      @@ -1,2 +1,2 @@\n       a\n      -b\n      +c\n      +d\n",
  );
  writeFileSync(join(dir, "notes.txt"), "ignored");
  const [only] = loadCases(dir);
  assert.deepEqual(only?.files, [
    { filename: "x.ts", patch: "@@ -1,2 +1,2 @@\n a\n-b\n+c\n+d", additions: 2, deletions: 1 },
  ]);
  assert.equal(only?.name, "a");
  assert.equal(only?.rule, null);
  assert.equal(only?.pr.changed_files, 1);
  writeFileSync(join(dir, "b.yaml"), "description: d\nexpect: maybe\ntitle: t\nbody: b\nfiles: []\n");
  assert.throws(() => loadCases(dir), /^Error: b\.yaml: /);
  const hit =
    "description: d\nexpect: needs_human\nrule: no-secrets\ntitle: t\nbody: b\nfiles:\n  - filename: x\n    patch: +y\n";
  writeFileSync(join(dir, "b.yaml"), hit);
  assert.equal(loadCases(dir)[1]?.rule, "no-secrets");
  writeFileSync(join(dir, "b.yaml"), hit.replace("needs_human", "approve"));
  assert.throws(() => loadCases(dir), /^Error: b\.yaml: rule は expect: needs_human の case にだけ書く$/);
});
