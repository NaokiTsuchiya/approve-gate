import type { Rule } from "../rules.ts";
import type { Finding } from "../verdict.ts";
import { addedPattern } from "./added-pattern.ts";
import { author } from "./author.ts";
import { changedPaths } from "./changed-paths.ts";
import type { CheckContext, Checker } from "./checker.ts";
import { type CiParams, ciResult } from "./ci-result.ts";
import { completeDiff } from "./complete-diff.ts";
import { labels } from "./labels.ts";
import { maxChangedLines } from "./max-changed-lines.ts";
import { sharedHead } from "./shared-head.ts";
import { unreadableChange } from "./unreadable-change.ts";

export type { CheckContext } from "./checker.ts";

// biome-ignore lint/suspicious/noExplicitAny: each checker validates its own params before run
const CHECKERS: Checker<any>[] = [
  changedPaths,
  addedPattern,
  maxChangedLines,
  completeDiff,
  labels,
  author,
  sharedHead,
  unreadableChange,
  ciResult,
];

const byName = new Map(CHECKERS.map((checker) => [checker.name, checker]));

export function checkerNames(): string[] {
  return [...byName.keys()];
}

export function parseCheck(name: unknown, params: unknown): { name: string; params: unknown } {
  if (typeof name !== "string") throw new Error("check の名前がない");
  const checker = byName.get(name);
  if (!checker) throw new Error(`check: ${name} というチェッカーはない（${checkerNames().join(", ")}）`);
  const parsed = checker.params.safeParse(params ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "with"}: ${issue.message}`);
    throw new Error(`check: ${name} の with が不正（${issues.join("; ")}）`);
  }
  return { name, params: parsed.data };
}

export function ciParams(rule: Rule): CiParams | null {
  return rule.check?.name === ciResult.name ? (rule.check.params as CiParams) : null;
}

export function runChecks(rules: Rule[], context: CheckContext): Finding[] {
  return rules.flatMap((rule) => {
    if (!rule.check) return [];
    const checker = byName.get(rule.check.name);
    if (!checker) throw new Error(`rules.${rule.id}: ${rule.check.name} というチェッカーはない`);
    return checker.run(rule.check.params, context).map((hit) => ({
      rule_id: rule.id,
      path: hit.path,
      line: hit.line,
      message: hit.message,
      source: "check" as const,
    }));
  });
}
