import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRuleFile, type Rule } from "./rules.ts";

const SET_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function loadStandardRules(rulesDir: string, set: string): Rule[] | null {
  if (!SET_NAME.test(set)) return null;
  const dir = join(rulesDir, set);
  let names: string[];
  try {
    // Stryker disable next-line MethodExpression: Node の readdir（libuv の scandir）が名前順で返すため sort を外しても結果が同じ。順序を libuv に頼らないために残す
    names = readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch {
    return null;
  }
  return names.map((name) => ({
    ...parseRuleFile(new TextDecoder().decode(readFileSync(join(dir, name)))),
    source: "standard" as const,
  }));
}
