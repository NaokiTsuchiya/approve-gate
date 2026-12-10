import { matchesGlob } from "node:path";
import { z } from "zod";
import type { CheckContext } from "./checks/checker.ts";

const names = z.array(z.string().min(1)).min(1).optional();

const When = z
  .strictObject({
    logins: names,
    types: z
      .array(z.enum(["User", "Bot", "Organization"]))
      .min(1)
      .optional(),
    branches: names,
    paths: names,
  })
  .refine((w) => w.logins || w.types || w.branches || w.paths, {
    message: "logins・types・branches・paths のどれかを指定する",
  });

export type When = z.infer<typeof When>;

export function parseWhen(value: unknown): When {
  const parsed = When.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "when"}: ${issue.message}`);
    throw new Error(`when が不正（${issues.join("; ")}）`);
  }
  return parsed.data;
}

export function applies(when: When | undefined, context: CheckContext): boolean {
  if (!when) return true;
  const { logins, types, branches, paths } = when;
  const login = context.author.toLowerCase();
  const matches = (globs: string[], name: string | undefined) =>
    name !== undefined && globs.some((glob) => matchesGlob(name, glob));
  return (
    (!logins || logins.some((name) => name.toLowerCase() === login)) &&
    (!types || types.includes(context.authorType as "User")) &&
    (!branches || matches(branches, context.headRef)) &&
    (!paths || context.files.some((file) => matches(paths, file.filename) || matches(paths, file.previous_filename)))
  );
}
