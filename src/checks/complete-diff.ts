import { z } from "zod";
import { defineChecker } from "./checker.ts";

export const completeDiff = defineChecker({
  name: "complete-diff",
  params: z.object({}),
  run(_params, { files, changedFiles }) {
    const missing = files
      .filter((file) => file.patch === undefined && file.additions + file.deletions > 0)
      .map((file) => ({
        path: file.filename,
        line: null,
        message: "差分が大きく、GitHub が差分の本文を返さないので、中身を確かめられない",
      }));
    if (files.length >= changedFiles) return missing;
    return [
      {
        path: "",
        line: null,
        message: `変更したファイルが ${changedFiles} 件あり、GitHub から取れたのは ${files.length} 件だけなので、残りを確かめられない`,
      },
      ...missing,
    ];
  },
});
