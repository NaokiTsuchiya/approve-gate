import { matchesGlob } from "node:path";
import { z } from "zod";
import { addedLines, defineChecker } from "./checker.ts";

const EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const SUBMODULE = /^Subproject commit [0-9a-f]{40}$/;

export const unreadableChange = defineChecker({
  name: "unreadable-change",
  params: z.object({ allow: z.array(z.string().min(1)).default([]) }),
  run({ allow }, { files }) {
    return files
      .filter((file) => !allow.some((glob) => matchesGlob(file.filename, glob)))
      .flatMap((file) => {
        if (addedLines(file.patch).some(({ text }) => SUBMODULE.test(text))) {
          return [
            {
              path: file.filename,
              line: null,
              message: "サブモジュールの指すコミットを変えている。取り込まれる中身はこの差分に出ない",
            },
          ];
        }
        const noText = file.patch === undefined && file.additions + file.deletions === 0;
        const explained = file.status === "renamed" || file.status === "removed" || file.sha === EMPTY_BLOB;
        if (!noText || explained) return [];
        return [
          {
            path: file.filename,
            line: null,
            message: "バイナリの追加や差し替え、またはモードの変更で、差分の本文がない。中身を確かめられない",
          },
        ];
      });
  },
});
