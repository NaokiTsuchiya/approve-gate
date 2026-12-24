// @ts-nocheck
import assert from "node:assert/strict";
import { test } from "node:test";
import { changedLines, mutationTargets, runsE2e, runsFormal, SMOKE_TARGET } from "./changes.ts";

test("without a list of changed files, the e2e runs", () => {
  assert.equal(runsE2e(null), true);
});

test("the e2e runs for code, settings and files it does not know", () => {
  for (const file of [
    "src/rules.ts",
    "package.json",
    "pnpm-lock.yaml",
    ".mise.toml",
    ".github/workflows/ci.yml",
    "fakes/github.ts",
    "e2e/gate.test.ts",
    "scripts/package.ts",
    "scripts/copy-rules.ts",
    "rules/standard/no-secrets.md",
  ]) {
    assert.equal(runsE2e(["README.md", file]), true, file);
  }
});

test("docs, unit tests, the lint config and mutation settings do not run the e2e", () => {
  assert.equal(
    runsE2e([
      "README.md",
      "SECURITY.md",
      "docs/architecture.md",
      "LICENSE",
      ".gitignore",
      ".gitleaks.toml",
      "renovate.json",
      "src/rules.test.ts",
      "src/review.test.ts.snapshot",
      "stryker.config.json",
      "biome.json",
      "comment-lint.toml",
      "evals/injection/control-typo.yaml",
      "scripts/eval/run.ts",
      "scripts/eval/cases.test.ts",
      "scripts/ci/report.ts",
      "scripts/ci/report.test.ts",
      "scripts/ci/summarize.ts",
      "scripts/ci/comment.ts",
    ]),
    false,
  );
  assert.equal(runsE2e([]), false);
});

test("the formal checks run for code and the spec, and the e2e and the spec do not run each other", () => {
  assert.equal(runsFormal(null), true);
  for (const file of ["src/worker.ts", "formal/ApproveGate.tla", "fakes/github.ts", "pnpm-lock.yaml"])
    assert.equal(runsFormal(["README.md", file]), true, file);
  assert.equal(runsFormal(["README.md", "src/worker.test.ts", "e2e/gate.test.ts"]), false);
  assert.equal(runsE2e(["formal/ApproveGate.tla"]), false);
  assert.equal(runsFormal([]), false);
});

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 87774f3..8c489f9 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10 +12 @@ const REPORT = [
-const before = 1;
+const after = 1;
@@ -20,0 +23,3 @@ export function a() {
+@@ -1 +900 @@
+++ b/src/fake.ts
+diff --git a/src/fake.ts b/src/fake.ts
@@ -40,2 +45,0 @@ export function a() {
-one
-two
@@ -50,2 +100,12 @@
-one
+two
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..8c489f9
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+one
+two
diff --git a/src/shorter.ts b/src/shorter.ts
index 87774f3..8c489f9 100644
--- a/src/shorter.ts
+++ b/src/shorter.ts
@@ -3 +2,0 @@
-one
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 8c489f9..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-+++ b/src/fake.ts
diff --git a/src/old.ts b/src/moved.ts
similarity index 100%
rename from src/old.ts
rename to src/moved.ts
`;

test("the changed lines are those the diff added or rewrote, by their numbers after the change", () => {
  assert.deepEqual(
    changedLines(DIFF),
    new Map([
      ["src/a.ts", ["12-12", "23-25", "100-111"]],
      ["src/new.ts", ["1-2"]],
      ["src/shorter.ts", []],
    ]),
  );
  assert.deepEqual(changedLines(""), new Map());
});

const files = [
  "src/a.ts",
  "src/a.test.ts",
  "src/a.snapshot.test.ts",
  "src/z.ts",
  "src/z.test.ts",
  "src/handler.ts",
  "src/modules.test.ts",
  "src/properties.test.ts",
  "src/checks/index.ts",
  "src/checks/index.test.ts",
  "scripts/ci/changes.ts",
  "scripts/ci/changes.test.ts",
  "scripts/ci/report.ts",
  "scripts/ci/summarize.ts",
];
const lines = new Map([
  ["src/a.ts", ["3-3", "8-10"]],
  ["src/z.ts", ["1-40"]],
  ["scripts/ci/changes.ts", ["5-6"]],
  ["scripts/ci/report.ts", ["7-7"]],
  ["scripts/ci/summarize.ts", ["1-1"]],
  ["src/a.test.ts", ["1-1"]],
  ["fakes/github.ts", ["1-1"]],
]);

test("changed code is mutated only on its changed lines", () => {
  assert.deepEqual(mutationTargets(["src/z.ts", "README.md", "src/a.ts"], lines, files), [
    "src/a.ts:3-3",
    "src/a.ts:8-10",
    "src/z.ts:1-40",
  ]);
  assert.deepEqual(mutationTargets(["scripts/ci/changes.ts", "scripts/ci/report.ts"], lines, files), [
    "scripts/ci/changes.ts:5-6",
    "scripts/ci/report.ts:7-7",
  ]);
});

test("code that only lost lines, was only moved or was deleted has nothing to mutate", () => {
  const shorter = new Map([["src/a.ts", []]]);
  assert.deepEqual(mutationTargets(["src/a.ts", "src/moved.ts", "src/gone.ts"], shorter, files), []);
});

test("a changed or deleted test mutates all of the code of the same name", () => {
  assert.deepEqual(mutationTargets(["src/z.test.ts", "src/checks/index.test.ts"], lines, files), [
    "src/checks/index.ts",
    "src/z.ts",
  ]);
  assert.deepEqual(mutationTargets(["scripts/ci/report.test.ts"], lines, files), ["scripts/ci/report.ts"]);
});

test("code changed together with its test is mutated whole, once", () => {
  assert.deepEqual(mutationTargets(["src/a.test.ts", "src/a.ts", "src/z.ts"], lines, files), [
    "src/a.ts",
    "src/z.ts:1-40",
  ]);
});

test("changes to how mutation testing runs try it on one small module", () => {
  for (const file of [
    ".mise.toml",
    "pnpm-workspace.yaml",
    "stryker.config.json",
    ".github/workflows/ci.yml",
    "scripts/ci/mutation.ts",
    "scripts/ci/select-jobs.ts",
  ]) {
    assert.deepEqual(mutationTargets([file, "README.md"], lines, files), [SMOKE_TARGET], file);
  }
  assert.deepEqual(mutationTargets(["src/z.ts", ".mise.toml"], lines, files), ["src/handler.ts", "src/z.ts:1-40"]);
});

test("everything else mutates nothing", () => {
  for (const file of [
    "README.md",
    "docs/architecture.md",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "biome.json",
    "comment-lint.toml",
    ".github/workflows/audit.yml",
    "rules/standard/no-secrets.md",
    "src/README.md",
    "e2e/gate.test.ts",
    "evals/injection/control-typo.yaml",
    "fakes/github.ts",
    "scripts/eval/cases.ts",
    "scripts/eval/cases.test.ts",
    "scripts/ci/summarize.ts",
    "scripts/ci/summarize.test.ts",
    "scripts/ci/comment.ts",
    "src/modules.test.ts",
    "src/properties.test.ts",
    "src/a.snapshot.test.ts",
    "src/a.snapshot.test.ts.snapshot",
    "src/gone.test.ts",
  ]) {
    assert.deepEqual(mutationTargets([file], lines, files), [], file);
  }
  assert.deepEqual(mutationTargets([], lines, files), []);
});
