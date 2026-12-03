import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadStandardRules } from "./standard-rules.ts";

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
