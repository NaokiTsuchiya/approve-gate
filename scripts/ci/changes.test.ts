// @ts-nocheck
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Imports, importsOf, mutationTargets, runsE2e, runsFormal, SMOKE_TARGET } from "./changes.ts";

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

test("relative imports are resolved from the importing file", () => {
  assert.deepEqual(
    importsOf(
      "src/checks/index.ts",
      [
        'import { matchesGlob } from "node:path";',
        'import { parseCheck } from "../rules.ts";',
        "import {",
        "  addedPattern,",
        "  changedPaths,",
        "} from './added-pattern.ts';",
        'export { defineChecker } from "./checker.ts";',
        "export type Shape = { kind: number };",
        'import "./side-effect.ts";',
        'const lazy = await import\u0028"./lazy.ts");',
      ].join("\n"),
    ),
    [
      "src/rules.ts",
      "src/checks/added-pattern.ts",
      "src/checks/checker.ts",
      "src/checks/side-effect.ts",
      "src/checks/lazy.ts",
    ],
  );
});

test("type-only imports are erased at run time and are not followed", () => {
  assert.deepEqual(
    importsOf(
      "src/gate.test.ts",
      [
        'import type { PullRequest } from "./github.ts";',
        "import type {",
        "  Rule,",
        '} from "./rules.ts";',
        'export type { Outcome } from "./verdict.ts";',
        'import { type GateDeps, runGate } from "./gate.ts";',
      ].join("\n"),
    ),
    ["src/gate.ts"],
  );
});

test("an import whose path is computed may load any module", () => {
  assert.equal(importsOf("src/modules.test.ts", "for (const m of ms) await import\u0028`./` + m);"), "any");
  assert.equal(importsOf("src/a.ts", "await import\u0028name);"), "any");
  assert.equal(importsOf("src/a.ts", "await import\u0028\n  name,\n);"), "any");
  assert.deepEqual(importsOf("src/a.ts", 'await import\u0028\n  "./b.ts"\n);'), ["src/b.ts"]);
});

test("the sources quoted in these tests are not read as this file's imports", () => {
  assert.deepEqual(
    importsOf("scripts/ci/changes.test.ts", readFileSync(import.meta.filename, "utf8")).at(0),
    "scripts/ci/changes.ts",
  );
});

const graph = new Map<string, Imports>([
  ["src/a.ts", ["src/b.ts"]],
  ["src/b.ts", ["src/a.ts", "src/data.json"]],
  ["src/c.ts", []],
  ["src/z.ts", []],
  ["src/handler.ts", ["src/a.ts"]],
  ["src/a.test.ts", ["src/a.ts", "fakes/github.ts"]],
  ["src/c.test.ts", ["src/c.ts", "fakes/msw.ts"]],
  ["src/z.test.ts", ["src/z.ts"]],
  ["src/z.snapshot.test.ts", ["src/c.ts", "fakes/snapshot.ts"]],
  ["src/properties.test.ts", ["src/c.ts", "fakes/properties.ts"]],
  ["fakes/snapshot.ts", []],
  ["fakes/properties.ts", []],
  ["src/modules.test.ts", "any"],
  ["fakes/github.ts", []],
  ["fakes/msw.ts", ["fakes/github.ts"]],
  ["scripts/ci/changes.ts", []],
  ["scripts/ci/changes.test.ts", ["scripts/ci/changes.ts"]],
  ["scripts/ci/select-jobs.ts", ["scripts/ci/changes.ts"]],
  ["scripts/eval/cases.ts", ["src/z.ts"]],
  ["scripts/eval/cases.test.ts", ["scripts/eval/cases.ts", "src/a.ts"]],
  ["scripts/ci/report.ts", []],
  ["scripts/ci/report.test.ts", ["scripts/ci/report.ts"]],
  ["scripts/ci/summarize.ts", ["scripts/ci/report.ts"]],
  ["scripts/ci/comment.ts", ["scripts/ci/report.ts"]],
]);

test("changes that cannot change a mutant's fate run no mutation testing", () => {
  assert.deepEqual(
    mutationTargets(
      [
        "README.md",
        "SECURITY.md",
        "docs/architecture.md",
        ".gitignore",
        ".gitleaks.toml",
        "e2e/gate.test.ts",
        "scripts/package.ts",
        "scripts/copy-rules.ts",
        "biome.json",
        ".github/workflows/audit.yml",
        "renovate.json",
        "evals/injection/control-typo.yaml",
        "scripts/eval/run.ts",
        "scripts/ci/summarize.ts",
        "scripts/ci/comment.ts",
      ],
      graph,
    ),
    [],
  );
  assert.deepEqual(mutationTargets([], graph), []);
});

test("changed code is mutated by itself", () => {
  assert.deepEqual(mutationTargets(["src/z.ts", "README.md", "src/c.ts"], graph), ["src/c.ts", "src/z.ts"]);
  assert.deepEqual(mutationTargets(["scripts/ci/changes.ts"], graph), ["scripts/ci/changes.ts"]);
  assert.deepEqual(mutationTargets(["scripts/ci/report.ts"], graph), ["scripts/ci/report.ts"]);
});

test("deleted code has nothing left to mutate", () => {
  assert.deepEqual(mutationTargets(["src/gone.ts", "src/z.ts"], graph), ["src/z.ts"]);
});

test("a changed test mutates the code it reaches through imports", () => {
  assert.deepEqual(mutationTargets(["src/z.test.ts", "src/a.test.ts"], graph), ["src/a.ts", "src/b.ts", "src/z.ts"]);
  assert.deepEqual(mutationTargets(["scripts/ci/changes.test.ts"], graph), ["scripts/ci/changes.ts"]);
  assert.deepEqual(mutationTargets(["scripts/ci/report.test.ts"], graph), ["scripts/ci/report.ts"]);
  assert.deepEqual(mutationTargets(["scripts/eval/cases.test.ts"], graph), ["src/a.ts", "src/b.ts", "src/z.ts"]);
  assert.deepEqual(mutationTargets(["scripts/eval/cases.ts"], graph), ["src/a.ts", "src/b.ts", "src/z.ts"]);
});

test("property and snapshot tests are not run on mutants, so neither they nor what only they use mutate anything", () => {
  for (const file of [
    "src/properties.test.ts",
    "src/z.snapshot.test.ts",
    "src/z.snapshot.test.ts.snapshot",
    "fakes/properties.ts",
    "fakes/snapshot.ts",
  ]) {
    assert.deepEqual(mutationTargets([file], graph), [], file);
  }
});

test("a changed fake mutates the code of every test that uses it, directly or not", () => {
  assert.deepEqual(mutationTargets(["fakes/github.ts"], graph), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.deepEqual(mutationTargets(["fakes/msw.ts"], graph), ["src/c.ts"]);
});

test("a test that imports computed paths reaches all code", () => {
  assert.deepEqual(mutationTargets(["src/modules.test.ts"], graph), [
    "scripts/ci/changes.ts",
    "scripts/ci/report.ts",
    "src/a.ts",
    "src/b.ts",
    "src/c.ts",
    "src/handler.ts",
    "src/z.ts",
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
    assert.deepEqual(mutationTargets([file, "README.md"], graph), [SMOKE_TARGET], file);
  }
  assert.deepEqual(mutationTargets(["src/z.ts", ".mise.toml"], graph), ["src/handler.ts", "src/z.ts"]);
});

test("dependencies, settings, rules, deleted tests and unknown files mutate nothing by themselves", () => {
  for (const file of [
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "rules/standard/no-secrets.md",
    "src/README.md",
    "src/gone.test.ts",
    "fakes/README.md",
  ]) {
    assert.deepEqual(mutationTargets(["src/z.ts", file], graph), ["src/z.ts"], file);
  }
});
