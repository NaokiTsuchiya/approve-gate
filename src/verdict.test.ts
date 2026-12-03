import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rule } from "./rules.ts";
import {
  COMMENT_MARKER,
  changedLines,
  commentBody,
  decide,
  type Finding,
  shouldComment,
  touchesGateConfig,
} from "./verdict.ts";

const rules: Rule[] = [
  { id: "block", title: "Block", severity: "blocking", locked: false, body: "", source: "standard" },
  { id: "ask", title: "Ask", severity: "human", locked: false, body: "", source: "standard" },
  { id: "note", title: "Note", severity: "warning", locked: false, body: "", source: "standard" },
];
const finding = (rule_id: string): Finding => ({ rule_id, path: "a.tf", line: 3, message: "m" });
const base = { rules, modelSummary: "ok", modelHumanReason: null, forcedHumanReasons: [], ruleWarnings: [] };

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

test("human-severity findings, model doubts and forced reasons need a human", () => {
  assert.equal(decide({ ...base, findings: [finding("ask")] }).verdict, "needs_human");
  assert.equal(decide({ ...base, findings: [], modelHumanReason: "unclear" }).verdict, "needs_human");
  assert.equal(decide({ ...base, findings: [], forcedHumanReasons: ["config"] }).conclusion, "action_required");
});

test("unknown rule ids are treated as warnings", () => {
  assert.equal(decide({ ...base, findings: [finding("made-up")] }).verdict, "approve");
});

test("touchesGateConfig catches edits, additions and renames", () => {
  const files = [
    { filename: "src/a.ts", additions: 1, deletions: 0 },
    { filename: ".github/approve-gate.yml", additions: 1, deletions: 0 },
    { filename: "x.md", previous_filename: ".github/approve-gate.yml", additions: 0, deletions: 0 },
  ];
  assert.deepEqual(touchesGateConfig(files), [".github/approve-gate.yml", ".github/approve-gate.yml"]);
  assert.equal(changedLines(files), 2);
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
  assert.match(body, /修正が必要/);
});
