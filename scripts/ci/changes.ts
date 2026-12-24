// @ts-nocheck
import { matchesGlob } from "node:path";

const DOCS = ["README.md", "SECURITY.md", "LICENSE", "docs/**", ".gitignore", ".gitleaks.toml", "renovate.json"];

const REPORT = [
  "scripts/ci/report.ts",
  "scripts/ci/report.test.ts",
  "scripts/ci/summarize.ts",
  "scripts/ci/comment.ts",
];

const APP_UNAFFECTED = [
  ...DOCS,
  ...REPORT,
  "src/**/*.test.ts",
  "src/**/*.snapshot",
  "stryker.config.json",
  "biome.json",
  "comment-lint.toml",
  "evals/**",
  "scripts/eval/**",
];

const E2E_UNAFFECTED = [...APP_UNAFFECTED, "formal/**"];
const FORMAL_UNAFFECTED = [...APP_UNAFFECTED, "e2e/**"];

const affects = (changed: readonly string[] | null, unaffected: readonly string[]) =>
  changed === null || changed.some((file) => !unaffected.some((glob) => matchesGlob(file, glob)));

export function runsE2e(changed: readonly string[] | null): boolean {
  return affects(changed, E2E_UNAFFECTED);
}

export function runsFormal(changed: readonly string[] | null): boolean {
  return affects(changed, FORMAL_UNAFFECTED);
}

const PIPELINE = [
  ".mise.toml",
  "pnpm-workspace.yaml",
  "stryker.config.json",
  ".github/workflows/ci.yml",
  "scripts/ci/mutation.ts",
  "scripts/ci/select-jobs.ts",
];
const MUTATED = ["src/**/*.ts", "scripts/ci/changes.ts", "scripts/ci/report.ts"];

export const SMOKE_TARGET = "src/handler.ts";

const isCode = (file: string) => !file.endsWith(".test.ts") && MUTATED.some((glob) => matchesGlob(file, glob));

export function changedLines(diff: string): Map<string, string[]> {
  const lines = new Map<string, string[]>();
  for (const section of diff.split(/^diff --git /m)) {
    const file = section.match(/^\+\+\+ b\/(.+)/m)?.[1];
    if (file === undefined) continue;
    const ranges = [...section.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gm)].flatMap(([, start, count = "1"]) =>
      count === "0" ? [] : [`${start}-${Number(start) + Number(count) - 1}`],
    );
    lines.set(file, ranges);
  }
  return lines;
}

export function mutationTargets(
  changed: readonly string[],
  lines: ReadonlyMap<string, readonly string[]>,
  files: readonly string[],
): string[] {
  const whole = new Set<string>();
  for (const file of changed) {
    if (PIPELINE.includes(file)) whole.add(SMOKE_TARGET);
    const tested = file.replace(".test.ts", ".ts");
    if (tested !== file && isCode(tested) && files.includes(tested)) whole.add(tested);
  }
  const partial = changed
    .filter((file) => isCode(file) && !whole.has(file))
    .flatMap((file) => (lines.get(file) ?? []).map((range) => `${file}:${range}`));
  return [...whole, ...partial].sort();
}
