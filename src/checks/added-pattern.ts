import { matchesGlob } from "node:path";
import { z } from "zod";
import { addedLines, defineChecker } from "./checker.ts";

function isRegExp(source: string): boolean {
  try {
    new RegExp(source);
  } catch {
    return false;
  }
  return true;
}

const regex = z.string().refine(isRegExp, { message: "正規表現として読めない" });

export const addedPattern = defineChecker({
  name: "added-pattern",
  params: z.object({
    patterns: z.array(regex).min(1),
    paths: z.array(z.string().min(1)).optional(),
    message: z.string().optional(),
  }),
  run({ patterns, paths, message }, { files }) {
    const expressions = patterns.map((source) => new RegExp(source));
    return files
      .filter((file) => !paths || paths.some((glob) => matchesGlob(file.filename, glob)))
      .flatMap((file) =>
        addedLines(file.patch)
          .filter(({ text }) => expressions.some((expression) => expression.test(text)))
          .map(({ line }) => ({ path: file.filename, line, message: message ?? "禁止しているパターンを追加している" })),
      );
  },
});
