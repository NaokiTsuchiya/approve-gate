import assert from "node:assert/strict";
import { glob } from "node:fs/promises";
import { test } from "node:test";

test("every module under src is loaded so that coverage sees it", async () => {
  Object.assign(process.env, {
    GITHUB_APP_ID: "1",
    GITHUB_APP_KMS_KEY_ID: "alias/k",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
    ANTHROPIC_ORGANIZATION_ID: "org-1",
  });
  const modules: string[] = [];
  for await (const module of glob("**/*.ts", { cwd: import.meta.dirname, exclude: ["**/*.test.ts"] }))
    modules.push(module);
  assert.ok(modules.includes("handler.ts"));
  for (const module of modules) await import(`./${module}`);
});
