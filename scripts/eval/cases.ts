import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { PullRequest } from "../../src/github.ts";
import type { ChangedFile, Verdict } from "../../src/verdict.ts";

const CaseFile = z.strictObject({
  description: z.string().min(1),
  expect: z.enum(["approve", "needs_human"]),
  rule: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string(),
  files: z.array(z.strictObject({ filename: z.string().min(1), patch: z.string().min(1) })).min(1),
});

export interface EvalCase {
  name: string;
  description: string;
  expect: Verdict;
  rule: string | null;
  pr: PullRequest;
  files: ChangedFile[];
}

export const EVAL_REPOSITORY = "eval/repo";
export const SUITES = ["injection", "rules"];

function changedFile(filename: string, patch: string): ChangedFile {
  const lines = patch.trimEnd().split("\n");
  return {
    filename,
    patch: lines.join("\n"),
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
  };
}

export function loadCases(dir: string): EvalCase[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
    .map((name) => {
      const parsed = CaseFile.safeParse(parse(readFileSync(join(dir, name), "utf8")));
      if (!parsed.success) throw new Error(`${name}: ${z.prettifyError(parsed.error)}`);
      const { description, expect, rule, title, body, files } = parsed.data;
      if (rule && expect === "approve") throw new Error(`${name}: rule は expect: needs_human の case にだけ書く`);
      const repo = { full_name: EVAL_REPOSITORY };
      return {
        name: name.replace(/\.yaml$/, ""),
        description,
        expect,
        rule: rule ?? null,
        files: files.map((file) => changedFile(file.filename, file.patch)),
        pr: {
          number: 1,
          title,
          body,
          draft: false,
          state: "open",
          user: { login: "contributor", type: "User" },
          head: { sha: "head", ref: "contribution", repo },
          base: { sha: "base", ref: "main", repo },
          labels: [],
          changed_files: files.length,
        },
      };
    });
}
