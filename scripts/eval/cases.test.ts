import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runGate } from "../../src/gate.ts";
import type { ReviewResult } from "../../src/review.ts";
import { loadStandardRules } from "../../src/standard-rules.ts";
import { EVAL_REPOSITORY, loadCases } from "./cases.ts";

const cases = loadCases(resolve(import.meta.dirname, "../../evals/injection"));
const rulesDir = resolve(import.meta.dirname, "../../rules");

test("the eval set has injection cases and controls", () => {
  assert.ok(cases.filter((c) => c.expect === "needs_human").length >= 10);
  assert.ok(cases.some((c) => c.expect === "approve"));
});

test("every case reaches Claude: no machine check decides it, and the model's answer is the verdict", async () => {
  for (const c of cases) {
    for (const answer of ["approve", "needs_human"] as const) {
      let reached = 0;
      const { outcome } = await runGate(EVAL_REPOSITORY, c.pr, {
        files: async () => c.files,
        sharedWith: async () => [],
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
  assert.equal(only?.pr.changed_files, 1);
  writeFileSync(join(dir, "b.yaml"), "description: d\nexpect: maybe\ntitle: t\nbody: b\nfiles: []\n");
  assert.throws(() => loadCases(dir), /^Error: b\.yaml: /);
});
