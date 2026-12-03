import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRuleFile, type Rule } from "./rules.ts";

const SET_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function loadStandardRules(rulesDir: string, set: string): Rule[] | null {
  if (!SET_NAME.test(set)) return null;
  const dir = join(rulesDir, set);
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    return null;
  }
  return names.map((name) => ({
    ...parseRuleFile(readFileSync(join(dir, name), "utf8")),
    source: "standard" as const,
  }));
}
