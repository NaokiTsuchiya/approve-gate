import type { Rule } from "./rules.ts";

export type Verdict = "approve" | "request_changes" | "needs_human";
export type Conclusion = "success" | "failure" | "action_required" | "neutral";

export interface Finding {
  rule_id: string;
  path: string;
  line: number | null;
  message: string;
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
  request_changes: "failure",
  needs_human: "action_required",
};

const TITLE: Record<Verdict, string> = {
  approve: "承認",
  request_changes: "修正が必要",
  needs_human: "人の確認が必要",
};

export function touchesGateConfig(files: ChangedFile[]): string[] {
  return files
    .flatMap((file) => [file.filename, file.previous_filename])
    .filter((name): name is string => name === GATE_CONFIG_PATH);
}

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
  modelSummary: string;
  modelHumanReason: string | null;
  forcedHumanReasons: string[];
  ruleWarnings: string[];
}): Outcome {
  const byId = new Map(input.rules.map((rule) => [rule.id, rule]));
  const severityOf = (finding: Finding) => byId.get(finding.rule_id)?.severity ?? "warning";

  const blocking = input.findings.filter((f) => severityOf(f) === "blocking");
  const human = input.findings.filter((f) => severityOf(f) === "human");
  const humanReasons = [
    ...input.forcedHumanReasons,
    ...(input.modelHumanReason ? [input.modelHumanReason] : []),
    ...human.map((f) => `${f.rule_id}: ${f.message}`),
  ];

  const verdict: Verdict =
    blocking.length > 0 ? "request_changes" : humanReasons.length > 0 ? "needs_human" : "approve";

  const lines = [input.modelSummary];
  if (humanReasons.length > 0) lines.push("", "### 人の確認が要る理由", ...humanReasons.map((r) => `- ${r}`));
  if (input.findings.length > 0) {
    lines.push(
      "",
      "### 指摘",
      ...input.findings.map(
        (f) => `- **${severityOf(f)}** \`${f.rule_id}\` ${f.path}${f.line ? `:${f.line}` : ""}: ${f.message}`,
      ),
    );
  }
  if (input.ruleWarnings.length > 0) lines.push("", "### ルール設定の警告", ...input.ruleWarnings.map((w) => `- ${w}`));

  return {
    verdict,
    conclusion: CONCLUSION[verdict],
    title: TITLE[verdict],
    summary: lines.join("\n"),
    annotations: input.findings.map((f) => {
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
