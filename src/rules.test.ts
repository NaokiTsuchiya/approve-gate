import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRules, parseRepoConfig, parseRuleFile, type Rule } from "./rules.ts";

const rule = (id: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  title: id,
  severity: "blocking",
  locked: false,
  body: "",
  source: "standard",
  ...extra,
});

test("parseRuleFile reads front matter and body", () => {
  const parsed = parseRuleFile(
    "---\nid: no-secrets\nseverity: blocking\nlocked: true\n---\n秘密値をコミットしない。\n",
  );
  assert.deepEqual(parsed, {
    id: "no-secrets",
    title: "no-secrets",
    severity: "blocking",
    locked: true,
    body: "秘密値をコミットしない。",
  });
});

test("parseRuleFile rejects an unknown severity", () => {
  assert.throws(() => parseRuleFile("---\nid: x\nseverity: fatal\n---\n"));
});

test("missing repo config falls back to the standard set", () => {
  const { config } = parseRepoConfig(null);
  assert.equal(config.extends, "standard");
  assert.deepEqual(
    mergeRules([rule("a")], config).rules.map((r) => r.id),
    ["a"],
  );
});

test("repo can disable, override and add rules", () => {
  const { config } = parseRepoConfig(`
disable: [a]
override:
  b: { severity: warning }
rules:
  - id: c
    severity: human
    description: 本番の変更は人が見る
`);
  const { rules, warnings } = mergeRules([rule("a"), rule("b")], config);
  assert.deepEqual(
    rules.map((r) => [r.id, r.severity, r.source]),
    [
      ["b", "warning", "standard"],
      ["c", "human", "repository"],
    ],
  );
  assert.deepEqual(warnings, []);
});

test("locked rules cannot be disabled or overridden", () => {
  const { config } = parseRepoConfig("disable: [a]\noverride:\n  a: { severity: warning }\n");
  const { rules, warnings } = mergeRules([rule("a", { locked: true })], config);
  assert.equal(rules[0].severity, "blocking");
  assert.equal(warnings.length, 2);
});

test("repo rules cannot shadow standard ids", () => {
  const { config } = parseRepoConfig("rules:\n  - id: a\n    severity: warning\n    description: x\n");
  const { rules, warnings } = mergeRules([rule("a")], config);
  assert.equal(rules[0].source, "standard");
  assert.match(warnings[0], /重なる/);
});

test("standard rules are not mutated by overrides", () => {
  const standard = [rule("a")];
  mergeRules(standard, parseRepoConfig("override:\n  a: { severity: warning }\n").config);
  assert.equal(standard[0].severity, "blocking");
});
