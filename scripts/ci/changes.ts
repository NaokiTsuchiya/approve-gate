import { matchesGlob, posix } from "node:path";

const DOCS = ["README.md", "SECURITY.md", "LICENSE", "docs/**", ".gitignore", ".gitleaks.toml", "renovate.json"];

const REPORT = [
  "scripts/ci/report.ts",
  "scripts/ci/report.test.ts",
  "scripts/ci/summarize.ts",
  "scripts/ci/comment.ts",
];

const E2E_UNAFFECTED = [
  ...DOCS,
  ...REPORT,
  "src/**/*.test.ts",
  "src/**/*.snapshot",
  "stryker.config.json",
  "biome.json",
  "evals/**",
  "scripts/eval/**",
];

export function runsE2e(changed: readonly string[] | null): boolean {
  return changed === null || changed.some((file) => !E2E_UNAFFECTED.some((glob) => matchesGlob(file, glob)));
}

export type Imports = readonly string[] | "any";

export function importsOf(file: string, source: string): Imports {
  if (/\bimport\(\s*[^\s"']/.test(source)) return "any";
  // Stryker disable next-line StringLiteral: 消した文の跡に何を置いても from や import の直後の引用符にはならない
  const runtime = source.replace(/\b(?:import|export) type\b[^"';]*/g, "");
  return [...runtime.matchAll(/\b(?:from|import)\(?\s*["'](\.\.?\/[^"']+)["']/g)].map(([, specifier]) =>
    posix.join(posix.dirname(file), specifier as string),
  );
}

const MUTATION_UNAFFECTED = [
  ...DOCS,
  "e2e/**",
  "scripts/package.ts",
  "scripts/copy-rules.ts",
  "scripts/eval/run.ts",
  "evals/**",
  "biome.json",
  ".github/**",
  "scripts/ci/summarize.ts",
  "scripts/ci/comment.ts",
];
const PIPELINE = [
  ".mise.toml",
  "pnpm-workspace.yaml",
  ".github/workflows/ci.yml",
  "scripts/ci/mutation.ts",
  "scripts/ci/select-jobs.ts",
];
const MUTATED = ["src/**/*.ts", "scripts/ci/changes.ts", "scripts/ci/report.ts"];
const TEST_SUPPORT = ["**/*.test.ts", "**/*.test.ts.snapshot", "fakes/**/*.ts", "scripts/eval/*.ts"];

export const SMOKE_TARGET = "src/handler.ts";

const isCode = (file: string) => !file.endsWith(".test.ts") && MUTATED.some((glob) => matchesGlob(file, glob));

function reachable(from: string, graph: ReadonlyMap<string, Imports>): Set<string> {
  const code = [...graph.keys()].filter(isCode);
  const seen = new Set<string>();
  const queue = [from];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file) || !graph.has(file)) continue;
    seen.add(file);
    const imports = graph.get(file) as Imports;
    queue.push(...(imports === "any" ? code : imports));
  }
  return seen;
}

export function mutationTargets(
  changed: readonly string[] | null,
  graph: ReadonlyMap<string, Imports>,
): string[] | null {
  if (changed === null) return null;
  const roots = [...graph.keys()].map((root) => reachable(root, graph));
  const targets = new Set<string>();
  for (const file of changed) {
    if (PIPELINE.includes(file)) targets.add(SMOKE_TARGET);
    else if (MUTATION_UNAFFECTED.some((glob) => matchesGlob(file, glob))) continue;
    else if (isCode(file)) {
      if (graph.has(file)) targets.add(file);
    } else {
      const support = file.replace(/\.snapshot$/, "");
      if (!TEST_SUPPORT.some((glob) => matchesGlob(file, glob)) || !graph.has(support)) return null;
      for (const reached of roots.filter((reached) => reached.has(support)))
        for (const covered of reached) if (isCode(covered)) targets.add(covered);
    }
  }
  return [...targets].sort();
}
