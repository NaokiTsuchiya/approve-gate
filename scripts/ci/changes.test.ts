import assert from "node:assert/strict";
import { test } from "node:test";
import { jobsToRun, mutationTargets } from "./changes.ts";

test("without a list of changed files, every job runs", () => {
  assert.deepEqual(jobsToRun(null), { mutation: true, e2e: true });
});

test("a change to the gate's code runs every job", () => {
  assert.deepEqual(jobsToRun(["README.md", "src/rules.ts"]), { mutation: true, e2e: true });
});

test("docs alone run neither job", () => {
  assert.deepEqual(jobsToRun(["README.md", "docs/architecture.md", ".gitignore", ".gitleaks.toml"]), {
    mutation: false,
    e2e: false,
  });
  assert.deepEqual(jobsToRun([]), { mutation: false, e2e: false });
});

test("unit tests and mutation settings do not run the e2e", () => {
  assert.deepEqual(jobsToRun(["src/rules.test.ts", "src/review.test.ts.snapshot", "stryker.config.json"]), {
    mutation: true,
    e2e: false,
  });
});

test("e2e and packaging changes do not run the mutation testing", () => {
  assert.deepEqual(jobsToRun(["e2e/gate.test.ts", "scripts/package.ts"]), { mutation: false, e2e: true });
});

test("files the lists do not know about run every job", () => {
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    ".mise.toml",
    ".github/workflows/ci.yml",
    "fakes/github.ts",
    "tsconfig.json",
    "scripts/ci/changes.ts",
    "rules/standard/no-secrets.md",
    "src/README.md",
  ]) {
    assert.deepEqual(jobsToRun([file]), { mutation: true, e2e: true }, file);
  }
});

test("the lint config runs neither job, and the rules copy step only the e2e", () => {
  assert.deepEqual(jobsToRun(["biome.json"]), { mutation: false, e2e: false });
  assert.deepEqual(jobsToRun(["scripts/copy-rules.ts"]), { mutation: false, e2e: true });
});

test("mutation testing is limited to the changed code only when no test or setting changed", () => {
  assert.equal(mutationTargets(null), null);
  assert.deepEqual(mutationTargets(["src/rules.ts", "src/checks/index.ts", "README.md"]), [
    "src/rules.ts",
    "src/checks/index.ts",
  ]);
  assert.deepEqual(mutationTargets(["scripts/ci/changes.ts"]), ["scripts/ci/changes.ts"]);
  assert.deepEqual(mutationTargets(["README.md"]), []);
  for (const other of [
    "src/rules.test.ts",
    "fakes/github.ts",
    "stryker.config.json",
    "package.json",
    "src/a.snapshot",
  ]) {
    assert.equal(mutationTargets(["src/rules.ts", other]), null, other);
  }
});
