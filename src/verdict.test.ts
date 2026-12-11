import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rule } from "./rules.ts";
import {
  auditLines,
  COMMENT_MARKER,
  changedLines,
  commentBody,
  decide,
  type Finding,
  GATE_CONFIG_PATH,
  humanOutcome,
  inheritedOutcome,
  observed,
  shouldComment,
  withAudit,
} from "./verdict.ts";

const rules: Rule[] = [
  { id: "ask", title: "Ask", severity: "human", locked: false, body: "", source: "standard" },
  { id: "note", title: "Note", severity: "warning", locked: false, body: "", source: "standard" },
];
const finding = (rule_id: string): Finding => ({ rule_id, path: "a.tf", line: 3, message: "m" });
const base = { rules, summary: "ok", humanReason: null, ruleWarnings: [] };

test("no findings approves", () => {
  assert.equal(decide({ ...base, findings: [] }).conclusion, "success");
});

test("warning findings still approve but are annotated", () => {
  const outcome = decide({ ...base, findings: [finding("note")] });
  assert.equal(outcome.verdict, "approve");
  assert.equal(outcome.annotations[0]?.annotation_level, "notice");
});

test("human-severity findings and model doubts need a human", () => {
  assert.equal(decide({ ...base, findings: [finding("ask")] }).verdict, "needs_human");
  assert.equal(decide({ ...base, findings: [], humanReason: "unclear" }).conclusion, "action_required");
});

test("the summary gives reasons per verdict and marks findings from checks", () => {
  const outcome = decide({
    ...base,
    findings: [finding("ask"), { ...finding("ask"), source: "check" }, finding("note")],
  });
  assert.equal(outcome.verdict, "needs_human");
  assert.equal(outcome.title, "人に委ねる");
  assert.match(outcome.summary, /### 人に委ねる理由\n- `ask` a.tf:3: m\n- `ask` a.tf:3: m（機械のチェック）\n/);
  assert.match(outcome.summary, /### 参考\n- `note`/);
  assert.doesNotMatch(outcome.summary, /修正/);
});

test("findings without a path are not annotated", () => {
  const outcome = decide({ ...base, findings: [{ rule_id: "ask", path: "", line: null, message: "too big" }] });
  assert.equal(outcome.annotations.length, 0);
  assert.match(outcome.summary, /- `ask`: too big/);
});

test("a finding for an unknown rule id hands the PR to a human", () => {
  const outcome = decide({ ...base, findings: [finding("made-up")] });
  assert.equal(outcome.verdict, "needs_human");
  assert.match(outcome.summary, /### 人に委ねる理由\n- `made-up`/);
  assert.equal(outcome.annotations[0]?.annotation_level, "warning");
  assert.equal(outcome.annotations[0]?.title, "made-up");
});

test("changedLines adds additions and deletions", () => {
  assert.equal(
    changedLines([
      { filename: "a", additions: 1, deletions: 2 },
      { filename: "b", additions: 3, deletions: 0 },
    ]),
    6,
  );
});

test("comments only when there is something to say, then keeps the comment up to date", () => {
  const clean = decide({ ...base, findings: [] });
  const noted = decide({ ...base, findings: [finding("note")] });
  const blocked = decide({ ...base, findings: [finding("ask")] });
  assert.equal(shouldComment(clean, false), false);
  assert.equal(shouldComment(clean, true), true);
  assert.equal(shouldComment(noted, false), true);
  assert.equal(shouldComment(blocked, false), true);
  assert.equal(shouldComment({ ...clean, conclusion: "neutral" }, true), false);
  const body = commentBody(blocked, "abc123");
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, /abc123/);
  assert.match(body, /人に委ねる/);
});

test("decide builds the whole outcome: sections, annotation levels, titles and lines", () => {
  const outcome = decide({
    ...base,
    summary: "要約",
    humanReason: "意図が分からない",
    ruleWarnings: ["disable: x は標準ルールにない"],
    findings: [
      { rule_id: "ask", path: "a.tf", line: 5, message: "m1", source: "model" },
      { rule_id: "note", path: "b.tf", line: null, message: "m2" },
      { rule_id: "made-up", path: "c.tf", line: 0, message: "m3" },
      { rule_id: "note", path: "d.tf", line: -2, message: "m4" },
      { rule_id: "ask", path: "", line: 7, message: "m5", source: "check" },
    ],
  });
  assert.deepEqual(outcome, {
    verdict: "needs_human",
    conclusion: "action_required",
    title: "人に委ねる",
    summary: [
      "要約",
      "",
      "### 人に委ねる理由",
      "- 意図が分からない",
      "- `ask` a.tf:5: m1",
      "- `made-up` c.tf: m3",
      "- `ask`: m5（機械のチェック）",
      "",
      "### 参考",
      "- `note` b.tf: m2",
      "- `note` d.tf:-2: m4",
      "",
      "### ルール設定の警告",
      "- disable: x は標準ルールにない",
    ].join("\n"),
    annotations: [
      { path: "a.tf", start_line: 5, end_line: 5, annotation_level: "warning", title: "Ask", message: "m1" },
      { path: "b.tf", start_line: 1, end_line: 1, annotation_level: "notice", title: "Note", message: "m2" },
      { path: "c.tf", start_line: 1, end_line: 1, annotation_level: "warning", title: "made-up", message: "m3" },
      { path: "d.tf", start_line: 1, end_line: 1, annotation_level: "notice", title: "Note", message: "m4" },
    ],
  });
});

test("a clean decision is approved with only the summary", () => {
  assert.deepEqual(decide({ ...base, findings: [] }), {
    verdict: "approve",
    conclusion: "success",
    title: "承認",
    summary: "ok",
    annotations: [],
  });
});

test("humanOutcome hands the PR to a human with the reason as the summary", () => {
  assert.deepEqual(humanOutcome("止まった"), {
    verdict: "needs_human",
    conclusion: "action_required",
    title: "人に委ねる",
    summary: "止まった",
    annotations: [],
  });
});

test("the comment is the marker, the verdict, the commit and the summary", () => {
  assert.equal(COMMENT_MARKER, "<!-- approve-gate -->");
  assert.equal(GATE_CONFIG_PATH, ".github/approve-gate.yml");
  assert.equal(
    commentBody(humanOutcome("理由"), "abc"),
    "<!-- approve-gate -->\n## approve-gate: 人に委ねる\n\n対象のコミット: abc\n\n理由",
  );
});

test("observed keeps the verdict and findings but concludes neutral and says why", () => {
  const outcome = humanOutcome("理由");
  assert.deepEqual(observed({ ...outcome, annotations: [] }), {
    verdict: "needs_human",
    conclusion: "neutral",
    title: "observe: 人に委ねる",
    summary:
      "observe モードなので、人に委ねるの判定を記録しただけで、承認も人への引き渡しもしていない（`.github/approve-gate.yml` の `mode`）。\n\n理由",
    annotations: [],
  });
});

test("the audit record names the commit, the base and its config, the rules looked at, the model and the gate version", () => {
  const audit = {
    headSha: "h1",
    baseRef: "main",
    configSha: "c1",
    checked: ["a", "b"],
    reviewed: ["c"],
    skipped: [],
    inheritedFrom: null,
    model: "claude-x",
    effort: "medium",
    version: "v1",
  };
  assert.deepEqual(auditLines(audit), [
    "- 判定したコミット: `h1`",
    "- base: `main`（設定を読んだコミット: `c1`）",
    "- 機械のチェックで見たルール: `a`, `b`",
    "- Claude が見たルール: `c`（`claude-x`、effort `medium`）",
    "- approve-gate のバージョン: `v1`",
  ]);
  assert.deepEqual(auditLines({ ...audit, configSha: null, checked: [], reviewed: [], model: null }), [
    "- 判定したコミット: `h1`",
    "- base: `main`（設定は読んでいない）",
    "- 機械のチェックで見たルール: なし",
    "- Claude が見たルール: なし（Claude は呼んでいない）",
    "- approve-gate のバージョン: `v1`",
  ]);
  assert.deepEqual(auditLines({ ...audit, skipped: ["d", "e"] }), [
    "- 判定したコミット: `h1`",
    "- base: `main`（設定を読んだコミット: `c1`）",
    "- 機械のチェックで見たルール: `a`, `b`",
    "- Claude が見たルール: `c`（`claude-x`、effort `medium`）",
    "- 条件（when）に合わないので見なかったルール: `d`, `e`",
    "- approve-gate のバージョン: `v1`",
  ]);
  const outcome = humanOutcome("理由");
  assert.deepEqual(withAudit(outcome, audit), {
    ...outcome,
    summary: ["理由", "", "### 判定の記録", ...auditLines(audit)].join("\n"),
  });
});

test("a carried-over verdict keeps the earlier conclusion and summary, says where it came from, and drops the old record", () => {
  const note = (from: string) =>
    `差分・タイトル・本文・ルールが ${from} のときと同じなので、そのときの判定を引き継いだ。Claude は呼んでいない。`;
  assert.deepEqual(inheritedOutcome({ conclusion: "success", summary: "ok" }, "c1"), {
    verdict: "approve",
    conclusion: "success",
    title: "承認",
    summary: `${note("c1")}\n\nok`,
    annotations: [],
  });
  assert.deepEqual(inheritedOutcome({ conclusion: "action_required", summary: "理由" }, "c1"), {
    verdict: "needs_human",
    conclusion: "action_required",
    title: "人に委ねる",
    summary: `${note("c1")}\n\n理由`,
    annotations: [],
  });

  const recorded = "要約\n\n### 参考\n- x\n\n### 判定の記録\n- 判定したコミット: `c1`";
  assert.equal(
    inheritedOutcome({ conclusion: "success", summary: recorded }, "c1").summary,
    `${note("c1")}\n\n要約\n\n### 参考\n- x`,
  );

  const twice = `${note("c1")}\n\n要約\n\n### 判定の記録\n- 判定したコミット: \`c2\``;
  assert.equal(inheritedOutcome({ conclusion: "success", summary: twice }, "c2").summary, `${note("c2")}\n\n要約`);

  const bare = "\n\n### 判定の記録\n- a";
  assert.equal(inheritedOutcome({ conclusion: "success", summary: bare }, "c1").summary, `${note("c1")}\n\n`);

  const quoted = "### 判定の記録 と書いた要約\n\n### 判定の記録\n- a\n\n### 判定の記録\n- b";
  assert.equal(
    inheritedOutcome({ conclusion: "success", summary: quoted }, "c1").summary,
    `${note("c1")}\n\n### 判定の記録 と書いた要約\n\n### 判定の記録\n- a`,
  );
});

test("the audit record says when the verdict was carried over from an earlier commit", () => {
  const lines = auditLines({
    headSha: "h2",
    baseRef: "main",
    configSha: "c1",
    checked: ["a"],
    reviewed: [],
    skipped: [],
    inheritedFrom: "h1",
    model: null,
    effort: "medium",
    version: "v1",
  });
  assert.equal(lines[3], "- Claude が見たルール: なし（`h1` の判定を引き継いだ）");
});
