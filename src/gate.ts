import { createHash } from "node:crypto";
import type { CiJob, LabelEvent } from "./checks/checker.ts";
import { type CiParams, reports } from "./checks/ci-result.ts";
import { ciParams, runChecks } from "./checks/index.ts";
import { type Prior, withWorkflows } from "./delivery.ts";
import { isFork, type PullRequest } from "./github.ts";
import { NO_USAGE, type PullRequestContext, type ReviewResult, type Usage } from "./review.ts";
import { type Mode, mergeRules, parseRepoConfig, type Rule } from "./rules.ts";
import {
  type ChangedFile,
  decide,
  type Finding,
  GATE_CONFIG_PATH,
  humanOutcome,
  inheritedOutcome,
  type Outcome,
  type Reason,
} from "./verdict.ts";
import { applies } from "./when.ts";

export interface GateDeps {
  files(): Promise<ChangedFile[]>;
  sharedWith(): Promise<number[]>;
  labelEvents(): Promise<LabelEvent[]>;
  ciJobs(workflow: string): Promise<{ id: number; name: string; conclusion: string }[] | null>;
  annotations(jobId: number): Promise<{ title: string; message: string }[]>;
  tip(branch: string): Promise<string>;
  fileAt(path: string, ref: string): Promise<string | null>;
  standardRules(set: string): Rule[] | null;
  review(rules: Rule[], pr: PullRequestContext): Promise<ReviewResult>;
  reviewer: string;
  inherit(fingerprint: string): Promise<(Prior & { from: string }) | null>;
}

export interface GateResult {
  outcome: Outcome;
  reasons: Reason[];
  costUsd: number;
  usage: Usage;
  mode: Mode;
  rules: string[];
  cleared: string[];
  judged: boolean;
  configSha: string | null;
  checked: string[];
  reviewed: string[];
  skipped: string[];
  model: string | null;
  fingerprint: string | null;
  inheritedFrom: string | null;
  waitingFor: string | null;
}

const ruleIds = (findings: Finding[]) => [...new Set(findings.map((f) => f.rule_id))];

async function readCi(
  workflows: string[],
  needs: CiParams[],
  deps: GateDeps,
): Promise<{ ci: CiJob[] } | { waitingFor: string }> {
  const ci: CiJob[] = [];
  for (const workflow of workflows) {
    const jobs = await deps.ciJobs(workflow);
    if (!jobs) return { waitingFor: workflow };
    for (const { id, name, conclusion } of jobs) {
      const wanted = needs.filter((need) => need.workflow === workflow && reports(need, { name, conclusion }));
      if (wanted.length === 0) continue;
      const results = (await deps.annotations(id)).filter(({ title }) => wanted.some((need) => need.title === title));
      ci.push({ workflow, name, conclusion, results });
    }
  }
  return { ci };
}

export async function runGate(repository: string, pr: PullRequest, deps: GateDeps): Promise<GateResult> {
  if (pr.draft) {
    return {
      reasons: ["draft"],
      costUsd: 0,
      usage: NO_USAGE,
      mode: "enforce",
      rules: [],
      cleared: [],
      judged: false,
      configSha: null,
      checked: [],
      reviewed: [],
      skipped: [],
      model: null,
      fingerprint: null,
      inheritedFrom: null,
      waitingFor: null,
      outcome: {
        verdict: "needs_human",
        conclusion: "action_required",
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
    labelEvents: await deps.labelEvents(),
    baseRef: pr.base.ref,
    files: await deps.files(),
    changedFiles: pr.changed_files,
    sharedWith: await deps.sharedWith(),
    ci: [],
  };

  const rules = ruleSet.rules.filter((rule) => applies(rule.when, context));
  const skipped = ruleSet.rules.filter((rule) => !rules.includes(rule)).map((rule) => rule.id);
  const fingerprintOf = () =>
    createHash("sha256")
      .update(JSON.stringify({ context, rules, ruleWarnings, mode: config.mode, reviewer: deps.reviewer }))
      .digest("hex")
      .slice(0, 32);
  if (rules.length === 0) {
    return {
      reasons: ["no-rules"],
      costUsd: 0,
      usage: NO_USAGE,
      mode: config.mode,
      rules: [],
      cleared: [],
      judged: true,
      configSha,
      checked: [],
      reviewed: [],
      skipped,
      model: null,
      fingerprint: fingerprintOf(),
      inheritedFrom: null,
      waitingFor: null,
      outcome: decide({
        rules,
        findings: [],
        summary: "判定していない。",
        humanReason: "有効なルールが 1 つもないので、承認してよいかを確かめられない",
        ruleWarnings,
      }),
    };
  }
  const severityOf = new Map(rules.map((rule) => [rule.id, rule.severity]));

  const isDecisive = (findings: Finding[]) => findings.some((f) => severityOf.get(f.rule_id) !== "warning");
  const reasonsOf = (findings: Finding[], humanReason: string | null): Reason[] => [
    ...(isDecisive(findings) ? (["rule"] as const) : []),
    ...(humanReason ? (["model"] as const) : []),
  ];
  const ciRules = rules.filter((rule) => ciParams(rule));
  const checked = runChecks(
    rules.filter((rule) => !ciRules.includes(rule)),
    context,
  );
  const seenRules = rules.filter((rule) => rule.check && !ciRules.includes(rule));
  const workflows: string[] = [];
  if (!isDecisive(checked)) {
    if (!context.fork) {
      const needs = rules.flatMap((rule) => ciParams(rule) ?? []);
      workflows.push(...new Set(needs.map((need) => need.workflow)));
      const read = await readCi(workflows, needs, deps);
      if ("waitingFor" in read) {
        return {
          reasons: [],
          costUsd: 0,
          usage: NO_USAGE,
          mode: config.mode,
          rules: [],
          cleared: [],
          judged: false,
          configSha,
          checked: [],
          reviewed: [],
          skipped,
          model: null,
          fingerprint: null,
          inheritedFrom: null,
          waitingFor: read.waitingFor,
          outcome: { ...humanOutcome(`${read.waitingFor} の完了を待っている。`), title: "CI の完了待ち" },
        };
      }
      context.ci = read.ci;
    }
    checked.push(...runChecks(ciRules, context));
    seenRules.push(...ciRules);
  }
  const fingerprint = withWorkflows(fingerprintOf(), workflows);
  const decisive = isDecisive(checked);
  const modelRules = rules.filter((rule) => !rule.check);
  const checkedIds = seenRules.map((rule) => rule.id);

  if (decisive || modelRules.length === 0) {
    const summary = decisive
      ? "機械のチェックで人に委ねることが決まったので、Claude には判定させていない。"
      : "機械のチェックだけで判定した。";
    return {
      reasons: reasonsOf(checked, null),
      costUsd: 0,
      usage: NO_USAGE,
      mode: config.mode,
      rules: ruleIds(checked),
      cleared: [],
      judged: true,
      configSha,
      checked: checkedIds,
      reviewed: [],
      skipped,
      model: null,
      fingerprint,
      inheritedFrom: null,
      waitingFor: null,
      outcome: decide({ rules, findings: checked, summary, humanReason: null, ruleWarnings }),
    };
  }

  const prior = await deps.inherit(fingerprint);
  if (prior) {
    return {
      reasons: prior.conclusion === "success" ? [] : ["inherited"],
      costUsd: 0,
      usage: NO_USAGE,
      mode: config.mode,
      rules: [],
      cleared: [],
      judged: true,
      configSha,
      checked: checkedIds,
      reviewed: [],
      skipped,
      model: null,
      fingerprint,
      inheritedFrom: prior.from,
      waitingFor: null,
      outcome: inheritedOutcome(prior, prior.from),
    };
  }

  const result = await deps.review(modelRules, context);
  const findings = [...checked, ...result.findings.map((f) => ({ ...f, source: "model" as const }))];
  const outcome = decide({
    rules,
    findings,
    summary: result.summary,
    humanReason: result.needsHumanReason,
    ruleWarnings,
  });
  return {
    reasons: reasonsOf(findings, result.needsHumanReason),
    costUsd: result.costUsd,
    usage: result.usage,
    mode: config.mode,
    rules: ruleIds(findings),
    cleared: result.cleared,
    judged: true,
    configSha,
    checked: checkedIds,
    reviewed: modelRules.map((rule) => rule.id),
    skipped,
    model: result.model,
    fingerprint,
    inheritedFrom: null,
    waitingFor: null,
    outcome,
  };
}
