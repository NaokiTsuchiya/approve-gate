import type { PullRequest } from "./github.ts";
import type { PullRequestContext, ReviewResult } from "./review.ts";
import { mergeRules, parseRepoConfig, type Rule } from "./rules.ts";
import {
  type ChangedFile,
  changedLines,
  decide,
  GATE_CONFIG_PATH,
  humanOutcome,
  type Outcome,
  touchesGateConfig,
} from "./verdict.ts";

export const DEFAULT_MAX_DIFF_LINES = 1500;

export interface GateDeps {
  files(): Promise<ChangedFile[]>;
  fileAt(path: string, ref: string): Promise<string | null>;
  standardRules(set: string): Rule[] | null;
  review(rules: Rule[], pr: PullRequestContext): Promise<ReviewResult>;
}

export interface GateResult {
  outcome: Outcome;
  costUsd: number;
}

export async function runGate(repository: string, pr: PullRequest, deps: GateDeps): Promise<GateResult> {
  if (pr.draft) {
    return {
      costUsd: 0,
      outcome: {
        verdict: "needs_human",
        conclusion: "neutral",
        title: "draft はレビューしない",
        summary: "Ready for review にするとレビューする。",
        annotations: [],
      },
    };
  }

  const { config, warnings } = parseRepoConfig(await deps.fileAt(GATE_CONFIG_PATH, pr.base.sha));
  let standard = deps.standardRules(config.extends);
  if (!standard) {
    warnings.push(`extends: ${config.extends} という標準ルールはないので standard を使った`);
    standard = deps.standardRules("standard") ?? [];
  }
  const ruleSet = mergeRules(standard, config);
  const allWarnings = [...warnings, ...ruleSet.warnings];

  const files = await deps.files();
  const lines = changedLines(files);
  const limit = config.maxDiffLines ?? DEFAULT_MAX_DIFF_LINES;
  if (lines > limit) {
    return {
      costUsd: 0,
      outcome: humanOutcome(`差分が ${lines} 行あり、自動レビューの上限（${limit} 行）を超えている。`, allWarnings),
    };
  }

  const result = await deps.review(ruleSet.rules, {
    repository,
    number: pr.number,
    title: pr.title,
    body: pr.body ?? "",
    author: pr.user.login,
    baseRef: pr.base.ref,
    files,
  });

  const forced = touchesGateConfig(files).length > 0 ? [`gate の設定（${GATE_CONFIG_PATH}）を変えている`] : [];
  const outcome = decide({
    rules: ruleSet.rules,
    findings: result.findings,
    modelSummary: result.summary,
    modelHumanReason: result.needsHumanReason,
    forcedHumanReasons: forced,
    ruleWarnings: allWarnings,
  });
  return { costUsd: result.costUsd, outcome };
}
