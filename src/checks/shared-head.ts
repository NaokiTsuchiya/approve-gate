import { z } from "zod";
import { defineChecker } from "./checker.ts";

export const sharedHead = defineChecker({
  name: "shared-head",
  params: z.object({}),
  run(_params, { sharedWith }) {
    if (sharedWith.length === 0) return [];
    const others = sharedWith.map((number) => `#${number}`).join("、");
    return [
      {
        path: "",
        line: null,
        message: `head のコミットを ${others} も使っている。check run はコミットに付くので、PR ごとに判定を分けられない`,
      },
    ];
  },
});
