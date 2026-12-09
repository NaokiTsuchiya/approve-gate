import { matchesGlob } from "node:path";
import { z } from "zod";
import { defineChecker } from "./checker.ts";

export const author = defineChecker({
  name: "author",
  params: z
    .object({
      logins: z.array(z.string().min(1)).min(1).optional(),
      types: z
        .array(z.enum(["User", "Bot", "Organization"]))
        .min(1)
        .optional(),
      fork: z.literal(true).optional(),
      branches: z.array(z.string().min(1)).min(1).optional(),
      message: z.string().optional(),
    })
    .refine((p) => p.logins || p.types || p.fork || p.branches, {
      message: "logins・types・fork・branches のどれかを指定する",
    }),
  run({ logins, types, fork, branches, message }, context) {
    const login = context.author.toLowerCase();
    const reasons = [
      ...(logins?.some((name) => name.toLowerCase() === login) ? [`作者が ${context.author}`] : []),
      ...(types?.includes(context.authorType as "User") ? [`作者の種類が ${context.authorType}`] : []),
      ...(fork && context.fork ? ["fork からの PR"] : []),
      ...(branches?.some((glob) => matchesGlob(context.headRef, glob)) ? [`ブランチが ${context.headRef}`] : []),
    ];
    return reasons.length === 0 ? [] : [{ path: "", line: null, message: message ?? reasons.join("、") }];
  },
});
