import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rule } from "./rules.ts";
import { COMMENT_MARKER, changedLines, commentBody, decide, type Finding, shouldComment } from "./verdict.ts";

const rules: Rule[] = [
  { id: "block", title: "Block", severity: "blocking", locked: false, body: "", source: "standard" },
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
  assert.equal(outcome.annotations[0].annotation_level, "notice");
});

test("blocking wins over human", () => {
  assert.equal(decide({ ...base, findings: [finding("ask"), finding("block")] }).conclusion, "failure");
});

test("human-severity findings and model doubts need a human", () => {
  assert.equal(decide({ ...base, findings: [finding("ask")] }).verdict, "needs_human");
  assert.equal(decide({ ...base, findings: [], humanReason: "unclear" }).conclusion, "action_required");
});

test("the summary gives reasons per verdict and marks findings from checks", () => {
  const outcome = decide({
    ...base,
    findings: [finding("block"), { ...finding("ask"), source: "check" }, finding("note")],
  });
  assert.equal(outcome.verdict, "reject");
  assert.equal(outcome.title, "承認しない");
  assert.match(outcome.summary, /### 承認しない理由\n- `block` a.tf:3: m\n/);
  assert.match(outcome.summary, /### 人の判断が要る理由\n- `ask` a.tf:3: m（機械のチェック）/);
  assert.match(outcome.summary, /### 参考\n- `note`/);
  assert.doesNotMatch(outcome.summary, /修正/);
});

test("findings without a path are not annotated", () => {
  const outcome = decide({ ...base, findings: [{ rule_id: "ask", path: "", line: null, message: "too big" }] });
  assert.equal(outcome.annotations.length, 0);
  assert.match(outcome.summary, /- `ask`: too big/);
});

test("unknown rule ids are treated as warnings", () => {
  assert.equal(decide({ ...base, findings: [finding("made-up")] }).verdict, "approve");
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
  const blocked = decide({ ...base, findings: [finding("block")] });
  assert.equal(shouldComment(clean, false), false);
  assert.equal(shouldComment(clean, true), true);
  assert.equal(shouldComment(noted, false), true);
  assert.equal(shouldComment(blocked, false), true);
  assert.equal(shouldComment({ ...clean, conclusion: "neutral" }, true), false);
  const body = commentBody(blocked, "abc123");
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, /abc123/);
  assert.match(body, /承認しない/);
});
