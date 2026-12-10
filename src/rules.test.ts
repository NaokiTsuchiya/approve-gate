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
  assert.deepEqual(warnings, ["disable: a は locked なので無効化できない", "override: a は locked なので変えられない"]);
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

test("rules can carry a when condition; a bad one fails a standard rule and leaves a repository rule unconditional", () => {
  const parsed = parseRuleFile("---\nid: bots\nseverity: human\nwhen:\n  types: [Bot]\n---\n");
  assert.deepEqual(parsed.when, { types: ["Bot"] });
  assert.equal("when" in parseRuleFile("---\nid: all\nseverity: human\n---\n"), false);
  assert.throws(() => parseRuleFile("---\nid: bots\nseverity: human\nwhen: {}\n---\n"), /when が不正/);

  const { config, warnings } = parseRepoConfig(
    [
      "rules:",
      "  - id: scoped",
      "    severity: human",
      "    description: d",
      "    when:",
      "      logins: ['renovate[bot]']",
      "  - id: typo",
      "    severity: human",
      "    description: d",
      "    when:",
      "      login: ['renovate[bot]']",
      "  - id: plain",
      "    severity: human",
      "    description: d",
    ].join("\n"),
  );
  assert.deepEqual(
    config.rules.map((rule) => [rule.id, rule.when, "when" in rule]),
    [
      ["scoped", { logins: ["renovate[bot]"] }, true],
      ["typo", undefined, false],
      ["plain", undefined, false],
    ],
  );
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]), /^rules\.typo: when が不正（.*）。条件なしで、すべての PR に適用する$/);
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

test("parseRuleFile requires front matter and an id", () => {
  assert.throws(() => parseRuleFile("no front matter"), /front matter/);
  assert.throws(() => parseRuleFile("---\n\n---\nbody"), /no id/);
  assert.throws(() => parseRuleFile('---\nid: ""\nseverity: human\n---\n'), /no id/);
  assert.throws(() => parseRuleFile("---\nid: x\nseverity: fatal\n---\n"), /^Error: rule x has an invalid severity$/);
  assert.deepEqual(parseRuleFile("---\nid: x\ntitle: X\nseverity: warning\nlocked: yes\n---\n  body  \n"), {
    id: "x",
    title: "X",
    severity: "warning",
    locked: false,
    body: "body",
  });
});

test("an empty repo config is the default config", () => {
  assert.deepEqual(parseRepoConfig(""), {
    config: { extends: "standard", mode: "enforce", rules: [], override: {}, disable: [] },
    warnings: [],
  });
  assert.equal(parseRepoConfig("extends: strict\n").config.extends, "strict");
});

test("unreadable repo rules are dropped with a warning", () => {
  const { config, warnings } = parseRepoConfig(`
rules:
  - not-an-object
  - null
  - { severity: human, description: no id }
  - { id: a, severity: human }
  - { id: b, severity: fatal, description: x }
  - { id: c, title: C, severity: warning, check: max-changed-lines, with: { max: 1 } }
`);
  assert.equal(warnings.length, 5);
  assert.ok(warnings.every((w) => w.startsWith("rules の項目を読めない")));
  assert.deepEqual(config.rules, [
    {
      id: "c",
      title: "C",
      severity: "warning",
      locked: false,
      body: "",
      source: "repository",
      check: { name: "max-changed-lines", params: { max: 1 } },
    },
  ]);
});

test("invalid overrides are dropped with a warning", () => {
  const { config, warnings } = parseRepoConfig(`
override:
  a: { severity: fatal }
  b: {}
  c: null
  d: { with: { max: 2 } }
  e: { severity: warning }
`);
  assert.deepEqual(config.override, { d: { with: { max: 2 } }, e: { severity: "warning" } });
  assert.deepEqual(warnings, [
    "override.a の severity が不正",
    "override.b に severity も with もない",
    "override.c に severity も with もない",
  ]);
});

test("override.with replaces params that are not objects", () => {
  const listed = rule("p", { check: { name: "changed-paths", params: { paths: ["a"] } } });
  for (const patch of ["[1]", "x"]) {
    const { config } = parseRepoConfig(`override:\n  p:\n    with: ${patch}\n`);
    const merged = mergeRules([listed], config);
    assert.match(String(merged.warnings[0]), /override\.p/, patch);
  }
});

test("disable and override of unknown rules warn", () => {
  const { config } = parseRepoConfig("disable: [x, 1]\noverride:\n  y: { severity: warning }\n");
  assert.deepEqual(config.disable, ["x"]);
  assert.deepEqual(mergeRules([], config).warnings, [
    "disable: x は標準ルールにない",
    "override: y は有効なルールにない",
  ]);
});

test("repository rules default their title to the id and trim the description", () => {
  const { config } = parseRepoConfig("rules:\n  - { id: r, severity: human, description: '  見る  ' }\n");
  assert.deepEqual(config.rules, [
    { id: "r", title: "r", severity: "human", locked: false, body: "見る", source: "repository" },
  ]);
});

test("an override that is not a map is ignored", () => {
  for (const text of ["override: abc\n", "override:\n", "override: 0\n"]) {
    assert.deepEqual(parseRepoConfig(text), {
      config: { extends: "standard", mode: "enforce", rules: [], override: {}, disable: [] },
      warnings: [],
    });
  }
});

test("override.with keeps the params it does not name, and severity stays without one", () => {
  const listed = rule("p", { check: { name: "changed-paths", params: { paths: ["a"], message: "m" } } });
  const { config } = parseRepoConfig("override:\n  p:\n    with: { paths: [b] }\n");
  const merged = mergeRules([listed], config);
  assert.deepEqual(merged.rules[0], {
    ...listed,
    check: { name: "changed-paths", params: { paths: ["b"], message: "m" } },
  });
  assert.deepEqual(merged.warnings, []);
});

test("override.with: null replaces the params and is rejected", () => {
  const listed = rule("p", { check: { name: "changed-paths", params: { paths: ["a"] } } });
  const merged = mergeRules([listed], parseRepoConfig("override:\n  p:\n    with: null\n").config);
  assert.deepEqual(merged.rules[0]?.check, { name: "changed-paths", params: { paths: ["a"] } });
  assert.match(String(merged.warnings[0]), /override\.p: check: changed-paths の with が不正/);
});

test("a disabled standard rule cannot be redefined by the repository under the same id", () => {
  const { config } = parseRepoConfig("disable: [a]\nrules:\n  - { id: a, severity: warning, description: 緩い }\n");
  const { rules, warnings } = mergeRules([rule("a"), rule("b")], config);
  assert.deepEqual(
    rules.map((r) => [r.id, r.source]),
    [["b", "standard"]],
  );
  assert.deepEqual(warnings, ["rules: a は標準ルールと id が重なるので無視した"]);
});

test("mode is enforce unless the repository asks to observe", () => {
  assert.equal(parseRepoConfig(null).config.mode, "enforce");
  assert.deepEqual(parseRepoConfig("mode: observe\n"), {
    config: { extends: "standard", mode: "observe", rules: [], override: {}, disable: [] },
    warnings: [],
  });
  assert.deepEqual(parseRepoConfig("mode: enforce\n"), {
    config: { extends: "standard", mode: "enforce", rules: [], override: {}, disable: [] },
    warnings: [],
  });
  assert.deepEqual(parseRepoConfig("mode: shadow\n"), {
    config: { extends: "standard", mode: "enforce", rules: [], override: {}, disable: [] },
    warnings: ['mode: "shadow" は enforce か observe にする'],
  });
});
