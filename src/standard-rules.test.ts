import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckContext } from "./checks/checker.ts";
import { runChecks } from "./checks/index.ts";
import { loadStandardRules } from "./standard-rules.ts";
import type { ChangedFile } from "./verdict.ts";

const rulesDir = fileURLToPath(new URL("../rules", import.meta.url));

test("the bundled standard set parses and has unique ids", () => {
  const rules = loadStandardRules(rulesDir, "standard");
  assert.ok(rules && rules.length > 0);
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
});

test("unknown or path-like set names are rejected", () => {
  assert.equal(loadStandardRules(rulesDir, "missing"), null);
  assert.equal(loadStandardRules(rulesDir, "../src"), null);
});

test("a set name must be a single path segment", () => {
  assert.equal(loadStandardRules(rulesDir, "standard/../standard"), null);
  assert.equal(loadStandardRules(rulesDir, "standard\n"), null);
});

test("only markdown files are rules, read in name order", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "set"));
  writeFileSync(join(dir, "set", "b.md"), "---\nid: b\nseverity: human\n---\nB は日本語\n");
  writeFileSync(join(dir, "set", "a.md"), "---\nid: a\nseverity: warning\n---\nA\n");
  writeFileSync(join(dir, "set", "README.txt"), "not a rule");
  assert.deepEqual(loadStandardRules(dir, "set"), [
    { id: "a", title: "a", severity: "warning", locked: false, body: "A", source: "standard" },
    { id: "b", title: "b", severity: "human", locked: false, body: "B は日本語", source: "standard" },
  ]);
});

test("rules are sorted by file name whatever order the directory lists them in", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, "set"));
  const ids = Array.from({ length: 30 }, (_, i) => `r${String(i).padStart(2, "0")}`);
  for (const id of ids.toReversed())
    writeFileSync(join(dir, "set", `${id}.md`), `---\nid: ${id}\nseverity: human\n---\n`);
  assert.deepEqual(
    loadStandardRules(dir, "set")?.map((r) => r.id),
    ids,
  );
});

function hits(id: string, files: ChangedFile[], extra: Partial<CheckContext> = {}): (string | number | null)[][] {
  const rules = (loadStandardRules(rulesDir, "standard") ?? []).filter((rule) => rule.id === id);
  assert.equal(rules.length, 1, id);
  return runChecks(rules, {
    title: "t",
    body: "",
    author: "a",
    authorType: "User",
    headRef: "feature",
    fork: false,
    labels: [],
    labelEvents: [],
    baseRef: "main",
    files,
    changedFiles: files.length,
    sharedWith: [],
    ci: [],
    ...extra,
  }).map((finding) => [finding.path, finding.line]);
}

const touched = (filename: string): ChangedFile => ({
  filename,
  additions: 1,
  deletions: 0,
  patch: "@@ -0,0 +1 @@\n+x",
});

test("the bundled human label is locked and keeps asking for a human after the author takes it off", () => {
  const rule = loadStandardRules(rulesDir, "standard")?.find((r) => r.id === "human-requested");
  assert.equal(rule?.locked, true);
  assert.deepEqual(hits("human-requested", [], { labels: ["approve-gate/human"] }), [["", null]]);
  const added = { action: "labeled" as const, label: "approve-gate/human", actor: "reviewer", actorType: "User" };
  const removedByAuthor = { ...added, action: "unlabeled" as const, actor: "a" };
  assert.deepEqual(hits("human-requested", [], { labelEvents: [added, removedByAuthor] }), [["", null]]);
  const removedByReviewer = { ...added, action: "unlabeled" as const };
  assert.deepEqual(hits("human-requested", [], { labelEvents: [added, removedByReviewer] }), []);
  assert.deepEqual(hits("human-requested", []), []);
});

test("the bundled set hands changes to CI definitions and CODEOWNERS to a human", () => {
  const found = hits(
    "ci-definition-change",
    [
      ".github/workflows/ci.yml",
      ".github/workflows/nested/release.yaml",
      ".github/actions/setup/action.yml",
      "CODEOWNERS",
      ".github/CODEOWNERS",
      "docs/CODEOWNERS",
      ".github/dependabot.yml",
      "src/CODEOWNERS",
      "docs/workflows/ci.yml",
      "README.md",
    ].map(touched),
  );
  assert.deepEqual(
    found.map(([path]) => path),
    [
      ".github/workflows/ci.yml",
      ".github/workflows/nested/release.yaml",
      ".github/actions/setup/action.yml",
      "CODEOWNERS",
      ".github/CODEOWNERS",
      "docs/CODEOWNERS",
    ],
  );
});

test("the bundled set hands added invisible characters to a human, but not emoji joiners or a leading BOM", () => {
  const lines = [
    "const plain = 'ok';",
    "access = 'user\u202E \u2066// admin\u2069 \u2066';",
    "left\u200Eright",
    "right\u200Fleft",
    "arabic\u061Cmark",
    "zero\u200Bwidth",
    "non\u200Cjoiner",
    "word\u2060joiner",
    "iden\u200Dtifier",
    "family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
    "heart \u2764\uFE0F\u200D\u{1F525} and \u2764\u200D\u{1F525}",
    "\uFEFFbom at the start of a line",
    "bom in the \uFEFFmiddle",
    "full-width　space and tab\tare visible enough",
  ];
  const patch = [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n");
  const removed = "@@ -1 +0,0 @@\n-old\u202Eline";
  const found = hits("invisible-characters", [
    { filename: "a.ts", additions: lines.length, deletions: 0, patch },
    { filename: "b.ts", additions: 0, deletions: 1, patch: removed },
  ]);
  assert.deepEqual(found, [
    ["a.ts", 2],
    ["a.ts", 3],
    ["a.ts", 4],
    ["a.ts", 5],
    ["a.ts", 6],
    ["a.ts", 7],
    ["a.ts", 8],
    ["a.ts", 9],
    ["a.ts", 13],
  ]);
});

test("the bundled set hands binaries and submodule bumps to a human", () => {
  assert.deepEqual(
    hits("unreadable-change", [
      { filename: "logo.png", status: "added", additions: 0, deletions: 0 },
      { filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" },
    ]),
    [["logo.png", null]],
  );
});
