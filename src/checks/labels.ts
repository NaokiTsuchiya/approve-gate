import { z } from "zod";
import { defineChecker } from "./checker.ts";

export const labels = defineChecker({
  name: "labels",
  params: z.object({
    names: z.array(z.string().min(1)).min(1),
    message: z.string().optional(),
  }),
  run({ names, message }, context) {
    return context.labels
      .filter((label) => names.includes(label))
      .map((label) => ({ path: "", line: null, message: message ?? `ラベル ${label} が付いている` }));
  },
});
