import { test } from "node:test";
import assert from "node:assert/strict";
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
