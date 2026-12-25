import assert from "node:assert/strict";
import { test } from "node:test";
import type { CheckContext } from "./checks/checker.ts";
import { applies, parseWhen } from "./when.ts";

const context = (overrides: Partial<CheckContext> = {}): CheckContext => ({
  title: "t",
  body: "",
  author: "renovate[bot]",
  authorType: "Bot",
  headRef: "renovate/pnpm",
  fork: false,
  labels: [],
  labelEvents: [],
  baseRef: "main",
  files: [{ filename: "pnpm-lock.yaml", additions: 1, deletions: 1 }],
  changedFiles: 1,
  sharedWith: [],
  ci: [],
  ...overrides,
});

test("a rule without when applies to every PR", () => {
  assert.equal(applies(undefined, context()), true);
});

test("each key of when narrows the PRs a rule applies to", () => {
  assert.equal(applies({ logins: ["Renovate[bot]", "x"] }, context()), true);
  assert.equal(applies({ logins: ["x"] }, context()), false);

  assert.equal(applies({ types: ["Bot"] }, context()), true);
  assert.equal(applies({ types: ["User", "Organization"] }, context()), false);

  assert.equal(applies({ branches: ["main", "renovate/**"] }, context()), true);
  assert.equal(applies({ branches: ["claude/**"] }, context()), false);

  assert.equal(applies({ paths: ["src/**", "*.yaml"] }, context()), true);
  assert.equal(applies({ paths: ["src/**"] }, context()), false);
  assert.equal(applies({ paths: ["src/**"] }, context({ files: [] })), false);
  const renamed = [{ filename: "lib/a.ts", previous_filename: "src/a.ts", additions: 0, deletions: 0 }];
  assert.equal(applies({ paths: ["src/**"] }, context({ files: renamed })), true);
  assert.equal(applies({ paths: ["lib/**"] }, context({ files: renamed })), true);
});

test("every key of when has to hold", () => {
  const all = { logins: ["renovate[bot]"], types: ["Bot" as const], branches: ["renovate/**"], paths: ["*.yaml"] };
  assert.equal(applies(all, context()), true);
  assert.equal(applies(all, context({ author: "a" })), false);
  assert.equal(applies(all, context({ authorType: "User" })), false);
  assert.equal(applies(all, context({ headRef: "feature" })), false);
  assert.equal(applies(all, context({ files: [{ filename: "a.ts", additions: 1, deletions: 0 }] })), false);
});

test("when is validated: known keys only, non-empty lists, and at least one key", () => {
  assert.deepEqual(parseWhen({ logins: ["a"], types: ["Bot"], branches: ["b/**"], paths: ["p"] }), {
    logins: ["a"],
    types: ["Bot"],
    branches: ["b/**"],
    paths: ["p"],
  });
  assert.deepEqual(parseWhen({ types: ["User", "Bot", "Organization"] }), { types: ["User", "Bot", "Organization"] });
  assert.throws(() => parseWhen({ logins: [], paths: [] }), /when が不正（logins: [^;]+; paths: [^;]+）/);
  assert.throws(() => parseWhen({}), /when が不正（when: logins・types・branches・paths のどれかを指定する）/);
  assert.throws(() => parseWhen("bot"), /when が不正（when: /);
  assert.throws(() => parseWhen({ login: ["a"] }), /when が不正/);
  assert.throws(() => parseWhen({ logins: [] }), /when が不正（logins: /);
  assert.throws(() => parseWhen({ logins: [""] }), /when が不正（logins\.0: /);
  assert.throws(() => parseWhen({ types: ["Robot"] }), /when が不正（types\.0: /);
  assert.throws(() => parseWhen({ types: [] }), /when が不正（types: /);
  assert.throws(() => parseWhen({ branches: [] }), /when が不正（branches: /);
  assert.throws(() => parseWhen({ paths: [], logins: ["a"] }), /when が不正（paths: /);
});
