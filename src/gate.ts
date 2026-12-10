import { runChecks } from "./checks/index.ts";
import { isFork, type PullRequest } from "./github.ts";
import type { PullRequestContext, ReviewResult } from "./review.ts";
import { type Mode, mergeRules, parseRepoConfig, type Rule } from "./rules.ts";
import { type ChangedFile, decide, type Finding, GATE_CONFIG_PATH, type Outcome } from "./verdict.ts";

export interface GateDeps {
  files(): Promise<ChangedFile[]>;
  sharedWith(): Promise<number[]>;
  tip(branch: string): Promise<string>;
  fileAt(path: string, ref: string): Promise<string | null>;
  standardRules(set: string): Rule[] | null;
  review(rules: Rule[], pr: PullRequestContext): Promise<ReviewResult>;
}

export interface GateResult {
  outcome: Outcome;
  costUsd: number;
  mode: Mode;
  rules: string[];
  cleared: string[];
  judged: boolean;
  configSha: string | null;
  checked: string[];
  reviewed: string[];
  model: string | null;
}

const ruleIds = (findings: Finding[]) => [...new Set(findings.map((f) => f.rule_id))];

export async function runGate(repository: string, pr: PullRequest, deps: GateDeps): Promise<GateResult> {
  if (pr.draft) {
    return {
      costUsd: 0,
      mode: "enforce",
      rules: [],
      cleared: [],
      judged: false,
      configSha: null,
      checked: [],
      reviewed: [],
      model: null,
      outcome: {
        verdict: "needs_human",
        conclusion: "neutral",
        title: "draft は判定しない",
        summary: "Ready for review にすると判定する。",
        annotations: [],
      },
    };
  }

  const configSha = await deps.tip(pr.base.ref);
  const { config, warnings } = parseRepoConfig(await deps.fileAt(GATE_CONFIG_PATH, configSha));
  let standard = deps.standardRules(config.extends);
  if (!standard) {
    warnings.push(`extends: ${config.extends} という標準ルールはないので standard を使った`);
    standard = deps.standardRules("standard");
    if (!standard) throw new Error("標準ルール（standard）を読めない");
  }
  const ruleSet = mergeRules(standard, config);
  const ruleWarnings = [...warnings, ...ruleSet.warnings];
  if (ruleSet.rules.length === 0) {
    return {
      costUsd: 0,
      mode: config.mode,
      rules: [],
      cleared: [],
      judged: true,
      configSha,
      checked: [],
      reviewed: [],
      model: null,
      outcome: decide({
        rules: ruleSet.rules,
        findings: [],
        summary: "判定していない。",
        humanReason: "有効なルールが 1 つもないので、承認してよいかを確かめられない",
        ruleWarnings,
      }),
    };
  }
  const severityOf = new Map(ruleSet.rules.map((rule) => [rule.id, rule.severity]));

  const context: PullRequestContext = {
    repository,
    number: pr.number,
    title: pr.title,
    body: pr.body ?? "",
    author: pr.user.login,
    authorType: pr.user.type,
    headRef: pr.head.ref,
    fork: isFork(pr),
    labels: pr.labels.map((label) => label.name),
    baseRef: pr.base.ref,
    files: await deps.files(),
    changedFiles: pr.changed_files,
    sharedWith: await deps.sharedWith(),
  };

  const checked = runChecks(ruleSet.rules, context);
  const decisive = checked.some((f) => severityOf.get(f.rule_id) !== "warning");
  const modelRules = ruleSet.rules.filter((rule) => !rule.check);
  const checkedIds = ruleSet.rules.filter((rule) => rule.check).map((rule) => rule.id);

  if (decisive || modelRules.length === 0) {
    const summary = decisive
      ? "機械のチェックで人に委ねることが決まったので、Claude には判定させていない。"
      : "機械のチェックだけで判定した。";
    return {
      costUsd: 0,
      mode: config.mode,
      rules: ruleIds(checked),
      cleared: [],
      judged: true,
      configSha,
      checked: checkedIds,
      reviewed: [],
      model: null,
      outcome: decide({ rules: ruleSet.rules, findings: checked, summary, humanReason: null, ruleWarnings }),
    };
  }

  const result = await deps.review(modelRules, context);
  const findings = [...checked, ...result.findings.map((f) => ({ ...f, source: "model" as const }))];
  const outcome = decide({
    rules: ruleSet.rules,
    findings,
    summary: result.summary,
    humanReason: result.needsHumanReason,
    ruleWarnings,
  });
  return {
    costUsd: result.costUsd,
    mode: config.mode,
    rules: ruleIds(findings),
    cleared: result.cleared,
    judged: true,
    configSha,
    checked: checkedIds,
    reviewed: modelRules.map((rule) => rule.id),
    model: result.model,
    outcome,
  };
}
