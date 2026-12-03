import { matchesGlob } from "node:path";

export type Job = "mutation" | "e2e";

const DOCS = ["README.md", "docs/**", ".gitignore"];

const UNAFFECTED: Record<Job, readonly string[]> = {
  mutation: [...DOCS, "e2e/**", "scripts/package.ts", "scripts/copy-rules.ts", "biome.json"],
  e2e: [...DOCS, "src/**/*.test.ts", "src/**/*.snapshot", "stryker.config.json", "biome.json"],
};

export function jobsToRun(changed: readonly string[] | null): Record<Job, boolean> {
  const affects = (job: Job) =>
    changed === null || changed.some((file) => !UNAFFECTED[job].some((glob) => matchesGlob(file, glob)));
  return { mutation: affects("mutation"), e2e: affects("e2e") };
}
