import type { Rule, Severity } from "./rules.ts";

export type Verdict = "approve" | "reject" | "needs_human";
export type Conclusion = "success" | "failure" | "action_required" | "neutral";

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
  annotation_level: "failure" | "warning" | "notice";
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
  additions: number;
  deletions: number;
  patch?: string;
}

export const GATE_CONFIG_PATH = ".github/approve-gate.yml";

const CONCLUSION: Record<Verdict, Conclusion> = {
  approve: "success",
  reject: "failure",
  needs_human: "action_required",
};

const TITLE: Record<Verdict, string> = {
  approve: "承認",
  reject: "承認しない",
  needs_human: "人の判断に回す",
};

export function changedLines(files: ChangedFile[]): number {
  return files.reduce((sum, file) => sum + file.additions + file.deletions, 0);
}

export function humanOutcome(reason: string, notes: string[] = []): Outcome {
  return {
    verdict: "needs_human",
    conclusion: "action_required",
    title: TITLE.needs_human,
    summary: [reason, ...notes.map((n) => `- ${n}`)].join("\n"),
    annotations: [],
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
  const severityOf = (finding: Finding) => byId.get(finding.rule_id)?.severity ?? "warning";
  const withSeverity = (severity: Severity) => input.findings.filter((f) => severityOf(f) === severity);

  const blocking = withSeverity("blocking");
  const human = withSeverity("human");
  const notes = withSeverity("warning");
  const humanReasons = [...(input.humanReason ? [input.humanReason] : []), ...human.map(describe)];

  const verdict: Verdict = blocking.length > 0 ? "reject" : humanReasons.length > 0 ? "needs_human" : "approve";

  const lines = [input.summary];
  const section = (heading: string, items: string[]) => {
    if (items.length > 0) lines.push("", `### ${heading}`, ...items.map((item) => `- ${item}`));
  };
  section("承認しない理由", blocking.map(describe));
  section("人の判断が要る理由", humanReasons);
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
        const line = f.line && f.line > 0 ? f.line : 1;
        return {
          path: f.path,
          start_line: line,
          end_line: line,
          annotation_level: severity === "blocking" ? "failure" : severity === "human" ? "warning" : "notice",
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
