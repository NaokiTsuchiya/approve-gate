import type { Rule, Severity } from "./rules.ts";

export type Verdict = "approve" | "needs_human";
export type Conclusion = "success" | "action_required" | "neutral";
export type Reason = "rule" | "model" | "no-rules" | "draft" | "inherited" | "kill-switch" | "error";

export interface Finding {
  rule_id: string;
  path: string;
  line: number | null;
  message: string;
  source?: "check" | "model";
}

export interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "warning" | "notice";
  title: string;
  message: string;
}

export interface Outcome {
  verdict: Verdict;
  conclusion: Conclusion;
  title: string;
  summary: string;
  annotations: Annotation[];
}

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  sha?: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export const GATE_CONFIG_PATH = ".github/approve-gate.yml";

const CONCLUSION: Record<Verdict, Conclusion> = {
  approve: "success",
  needs_human: "action_required",
};

const TITLE: Record<Verdict, string> = {
  approve: "承認",
  needs_human: "人に委ねる",
};

export function changedLines(files: ChangedFile[]): number {
  return files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
}

export function humanOutcome(reason: string): Outcome {
  return {
    verdict: "needs_human",
    conclusion: "action_required",
    title: TITLE.needs_human,
    summary: reason,
    annotations: [],
  };
}

export function mergeGroupOutcome(): Outcome {
  return {
    verdict: "approve",
    conclusion: "success",
    title: "merge queue は判定しない",
    summary:
      "merge queue が作ったコミットなので判定していない。queue に入った PR は、それぞれの PR で判定を終えている。",
    annotations: [],
  };
}

export function observed(outcome: Outcome): Outcome {
  return {
    ...outcome,
    conclusion: "neutral",
    title: `observe: ${outcome.title}`,
    summary: [
      `observe モードなので、${outcome.title}の判定を記録しただけで、承認も人への引き渡しもしていない（\`${GATE_CONFIG_PATH}\` の \`mode\`）。`,
      "",
      outcome.summary,
    ].join("\n"),
  };
}

export function decide(input: {
  rules: Rule[];
  findings: Finding[];
  summary: string;
  humanReason: string | null;
  ruleWarnings: string[];
}): Outcome {
  const byId = new Map(input.rules.map((rule) => [rule.id, rule]));
  const severityOf = (finding: Finding) => byId.get(finding.rule_id)?.severity ?? "human";
  const withSeverity = (severity: Severity) => input.findings.filter((f) => severityOf(f) === severity);

  const human = withSeverity("human");
  const notes = withSeverity("warning");
  const humanReasons = [...(input.humanReason ? [input.humanReason] : []), ...human.map(describe)];

  const verdict: Verdict = humanReasons.length > 0 ? "needs_human" : "approve";

  const lines = [input.summary];
  const section = (heading: string, items: string[]) => {
    if (items.length > 0) lines.push("", `### ${heading}`, ...items.map((item) => `- ${item}`));
  };
  section("人に委ねる理由", humanReasons);
  section("参考", notes.map(describe));
  section("ルール設定の警告", input.ruleWarnings);

  return {
    verdict,
    conclusion: CONCLUSION[verdict],
    title: TITLE[verdict],
    summary: lines.join("\n"),
    annotations: input.findings
      .filter((f) => f.path !== "")
      .map((f) => {
        const severity = severityOf(f);
        const line = Math.max(1, Number(f.line));
        return {
          path: f.path,
          start_line: line,
          end_line: line,
          annotation_level: severity === "human" ? "warning" : "notice",
          title: byId.get(f.rule_id)?.title ?? f.rule_id,
          message: f.message,
        };
      }),
  };
}

function describe(finding: Finding): string {
  const where = finding.path ? ` ${finding.path}${finding.line ? `:${finding.line}` : ""}` : "";
  const by = finding.source === "check" ? "（機械のチェック）" : "";
  return `\`${finding.rule_id}\`${where}: ${finding.message}${by}`;
}

const AUDIT_HEADING = "### 判定の記録";
const INHERITED = "差分・タイトル・本文・ルールが ";

export function inheritedOutcome(
  prior: { conclusion: "success" | "action_required"; summary: string },
  from: string,
): Outcome {
  const verdict: Verdict = prior.conclusion === "success" ? "approve" : "needs_human";
  const audit = prior.summary.lastIndexOf(`\n\n${AUDIT_HEADING}`);
  const judged = audit < 0 ? prior.summary : prior.summary.slice(0, audit);
  const body = judged.startsWith(INHERITED) ? judged.slice(judged.indexOf("\n\n") + 2) : judged;
  const note = `${INHERITED}${from} のときと同じなので、そのときの判定を引き継いだ。Claude は呼んでいない。`;
  return {
    verdict,
    conclusion: prior.conclusion,
    title: TITLE[verdict],
    summary: [note, "", body].join("\n"),
    annotations: [],
  };
}

export interface Audit {
  headSha: string;
  baseRef: string;
  configSha: string | null;
  checked: string[];
  reviewed: string[];
  skipped: string[];
  inheritedFrom: string | null;
  model: string | null;
  effort: string;
  version: string;
}

const code = (value: string) => `\`${value}\``;

export function auditLines(audit: Audit): string[] {
  const ids = (list: string[]) => (list.length > 0 ? list.map(code).join(", ") : "なし");
  const config = audit.configSha ? `設定を読んだコミット: ${code(audit.configSha)}` : "設定は読んでいない";
  const reviewer = audit.model
    ? `（${code(audit.model)}、effort ${code(audit.effort)}）`
    : audit.inheritedFrom
      ? `（${code(audit.inheritedFrom)} の判定を引き継いだ）`
      : "（Claude は呼んでいない）";
  return [
    `- 判定したコミット: ${code(audit.headSha)}`,
    `- base: ${code(audit.baseRef)}（${config}）`,
    `- 機械のチェックで見たルール: ${ids(audit.checked)}`,
    `- Claude が見たルール: ${ids(audit.reviewed)}${reviewer}`,
    ...(audit.skipped.length > 0 ? [`- 条件（when）に合わないので見なかったルール: ${ids(audit.skipped)}`] : []),
    `- approve-gate のバージョン: ${code(audit.version)}`,
  ];
}

export function withAudit(outcome: Outcome, audit: Audit): Outcome {
  return { ...outcome, summary: [outcome.summary, "", AUDIT_HEADING, ...auditLines(audit)].join("\n") };
}

export const COMMENT_MARKER = "<!-- approve-gate -->";

export function shouldComment(outcome: Outcome, hasExisting: boolean): boolean {
  if (outcome.conclusion === "neutral") return false;
  return hasExisting || outcome.verdict !== "approve" || outcome.annotations.length > 0;
}

export function commentBody(outcome: Outcome, headSha: string): string {
  return [
    COMMENT_MARKER,
    `## approve-gate: ${outcome.title}`,
    "",
    `対象のコミット: ${headSha}`,
    "",
    outcome.summary,
  ].join("\n");
}
