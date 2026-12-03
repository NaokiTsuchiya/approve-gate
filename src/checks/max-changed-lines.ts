import { z } from "zod";
import { changedLines } from "../verdict.ts";
import { defineChecker } from "./checker.ts";

export const maxChangedLines = defineChecker({
  name: "max-changed-lines",
  params: z.object({ max: z.number().int().positive() }),
  run({ max }, { files }) {
    const lines = changedLines(files);
    return lines > max
      ? [{ path: "", line: null, message: `差分が ${lines} 行あり、上限（${max} 行）を超えている` }]
      : [];
  },
});
