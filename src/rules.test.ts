import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeRules, parseRepoConfig, parseRuleFile, type Rule } from "./rules.ts";

const rule = (id: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  title: id,
  severity: "human",
  locked: false,
  body: "",
  source: "standard",
  ...extra,
});

test("parseRuleFile reads front matter and body", () => {
  const parsed = parseRuleFile("---\nid: no-secrets\nseverity: human\nlocked: true\n---\n秘密値をコミットしない。\n");
  assert.deepEqual(parsed, {
    id: "no-secrets",
    title: "no-secrets",
    severity: "human",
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
  assert.equal(rules[0]?.severity, "human");
  assert.equal(warnings.length, 2);
});

test("repo rules cannot shadow standard ids", () => {
  const { config } = parseRepoConfig("rules:\n  - id: a\n    severity: warning\n    description: x\n");
  const { rules, warnings } = mergeRules([rule("a")], config);
  assert.equal(rules[0]?.source, "standard");
  assert.match(String(warnings[0]), /重なる/);
});

test("standard rules are not mutated by overrides", () => {
  const standard = [rule("a")];
  mergeRules(standard, parseRepoConfig("override:\n  a: { severity: warning }\n").config);
  assert.equal(standard[0]?.severity, "human");
});

test("parseRuleFile reads a check and validates its params", () => {
  const parsed = parseRuleFile("---\nid: size\nseverity: human\ncheck: max-changed-lines\nwith:\n  max: 10\n---\n");
  assert.deepEqual(parsed.check, { name: "max-changed-lines", params: { max: 10 } });
  assert.throws(() => parseRuleFile("---\nid: size\nseverity: human\ncheck: max-changed-lines\n---\n"), /with/);
});

test("repository check rules with bad params are dropped with a warning", () => {
  const { config, warnings } = parseRepoConfig(
    "rules:\n  - id: m\n    severity: human\n    check: changed-paths\n    with: {}\n",
  );
  assert.equal(config.rules.length, 0);
  assert.match(String(warnings[0]), /rules\.m: check: changed-paths の with が不正/);
});

test("override.with merges into a check's params, but not for locked or non-check rules", () => {
  const sized = rule("size", { severity: "human", check: { name: "max-changed-lines", params: { max: 10 } } });
  const locked = rule("cfg", {
    locked: true,
    check: { name: "changed-paths", params: { paths: ["x"] } },
  });
  const { config } = parseRepoConfig(
    "override:\n  size:\n    with: { max: 99 }\n  cfg:\n    with: { paths: ['y'] }\n  plain:\n    with: { a: 1 }\n",
  );
  const merged = mergeRules([sized, locked, rule("plain")], config);
  assert.deepEqual(merged.rules.find((r) => r.id === "size")?.check?.params, { max: 99 });
  assert.deepEqual(merged.rules.find((r) => r.id === "cfg")?.check?.params, { paths: ["x"] });
  assert.equal(merged.warnings.length, 2);
  assert.match(merged.warnings.join("\n"), /cfg は locked/);
  assert.match(merged.warnings.join("\n"), /plain は check のルールではない/);
});

test("override.with with bad params keeps the old params and warns", () => {
  const sized = rule("size", { severity: "human", check: { name: "max-changed-lines", params: { max: 10 } } });
  const { config } = parseRepoConfig("override:\n  size:\n    with: { max: 0 }\n");
  const merged = mergeRules([sized], config);
  assert.deepEqual(merged.rules[0]?.check?.params, { max: 10 });
  assert.match(String(merged.warnings[0]), /override\.size/);
});
