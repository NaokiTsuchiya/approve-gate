import { matchesGlob } from "node:path";
import { z } from "zod";
import { defineChecker } from "./checker.ts";

export const changedPaths = defineChecker({
  name: "changed-paths",
  params: z.object({
    paths: z.array(z.string().min(1)).min(1),
    message: z.string().optional(),
  }),
  run({ paths, message }, { files }) {
    return files.flatMap((file) => {
      const names = [file.filename, file.previous_filename].filter((n): n is string => typeof n === "string");
      const matched = names.find((name) => paths.some((glob) => matchesGlob(name, glob)));
      return matched ? [{ path: file.filename, line: null, message: message ?? `${matched} を変えている` }] : [];
    });
  },
});
