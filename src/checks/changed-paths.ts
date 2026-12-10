import { matchesGlob } from "node:path";
import { z } from "zod";
import { defineChecker } from "./checker.ts";

const globs = z.array(z.string().min(1)).min(1).optional();

export const changedPaths = defineChecker({
  name: "changed-paths",
  params: z
    .object({ paths: globs, except: globs, message: z.string().optional() })
    .refine((p) => p.paths || p.except, { message: "paths か except のどちらかを指定する" }),
  run({ paths, except, message }, { files }) {
    const matches = (name: string, list: string[]) => list.some((glob) => matchesGlob(name, glob));
    const hit = (name: string) => (!paths || matches(name, paths)) && !(except && matches(name, except));
    return files.flatMap((file) => {
      const names = [file.filename, file.previous_filename].filter((n): n is string => typeof n === "string");
      const matched = names.find(hit);
      return matched ? [{ path: file.filename, line: null, message: message ?? `${matched} を変えている` }] : [];
    });
  },
});
