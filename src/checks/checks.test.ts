import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rule } from "../rules.ts";
import type { ChangedFile } from "../verdict.ts";
import { addedLines, type CiJob, type LabelEvent } from "./checker.ts";
import { checkerNames, ciParams, parseCheck, runChecks } from "./index.ts";
import { stillRequested } from "./labels.ts";

const context = (files: ChangedFile[]) => ({
  title: "t",
  body: "",
  author: "a",
  authorType: "User",
  headRef: "feature",
  fork: false,
  labels: [],
  labelEvents: [],
  baseRef: "main",
  files,
  changedFiles: files.length,
  sharedWith: [] as number[],
  ci: [],
});
const rule = (name: string, params: unknown): Rule => ({
  id: name,
  title: name,
  severity: "human",
  locked: false,
  body: "",
  source: "standard",
  check: parseCheck(name, params),
});

test("addedLines numbers added lines in the new file across hunks", () => {
  const patch = ["@@ -1,3 +1,4 @@", " a", "-b", "+B", "+C", " d", "@@ -10,2 +11,2 @@", " x", "+y"].join("\n");
  assert.deepEqual(addedLines(patch), [
    { line: 2, text: "B" },
    { line: 3, text: "C" },
    { line: 12, text: "y" },
  ]);
  assert.deepEqual(addedLines(undefined), []);
});

test("changed-paths matches globs on new and previous names", () => {
  const found = runChecks([rule("changed-paths", { paths: ["db/migrations/**"] })], {
    ...context([
      { filename: "src/a.ts", additions: 1, deletions: 0 },
      { filename: "db/migrations/001.sql", additions: 1, deletions: 0 },
      { filename: "archive/002.sql", previous_filename: "db/migrations/002.sql", additions: 0, deletions: 0 },
    ]),
  });
  assert.deepEqual(
    found.map((f) => [f.path, f.message, f.source]),
    [
      ["db/migrations/001.sql", "db/migrations/001.sql を変えている", "check"],
      ["archive/002.sql", "db/migrations/002.sql を変えている", "check"],
    ],
  );
});

test("changed-paths with except hits what lies outside the list, including dotfiles and the old name of a rename", () => {
  const files: ChangedFile[] = [
    { filename: "pnpm-lock.yaml", additions: 1, deletions: 1 },
    { filename: "packages/a/package.json", additions: 1, deletions: 1 },
    { filename: ".github/workflows/ci.yml", additions: 1, deletions: 0 },
    { filename: "src/a.ts", additions: 1, deletions: 0 },
    { filename: "package.json", previous_filename: "src/old.json", additions: 0, deletions: 0 },
  ];
  const outside = runChecks(
    [rule("changed-paths", { except: ["pnpm-lock.yaml", "package.json", "**/package.json"] })],
    context(files),
  );
  assert.deepEqual(
    outside.map((f) => [f.path, f.message]),
    [
      [".github/workflows/ci.yml", ".github/workflows/ci.yml を変えている"],
      ["src/a.ts", "src/a.ts を変えている"],
      ["package.json", "src/old.json を変えている"],
    ],
  );

  const both = runChecks([rule("changed-paths", { paths: ["src/**"], except: ["src/old.json"] })], context(files));
  assert.deepEqual(
    both.map((f) => f.path),
    ["src/a.ts"],
  );

  assert.throws(() => parseCheck("changed-paths", {}), /paths か except のどちらかを指定する/);
  assert.throws(() => parseCheck("changed-paths", { message: "m" }), /paths か except のどちらかを指定する/);
  assert.throws(() => parseCheck("changed-paths", { except: [] }), /except/);
});

test("added-pattern reports matching added lines, optionally only in some paths", () => {
  const files: ChangedFile[] = [
    { filename: "a.ts", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+ok\n+AKIAIOSFODNN7EXAMPLE" },
    { filename: "b.md", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-AKIAIOSFODNN7EXAMPLE\n+gone" },
    { filename: "c.md", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+AKIAIOSFODNN7EXAMPLE" },
  ];
  const all = runChecks([rule("added-pattern", { patterns: ["AKIA[0-9A-Z]{16}"] })], context(files));
  assert.deepEqual(
    all.map((f) => [f.path, f.line]),
    [
      ["a.ts", 2],
      ["c.md", 1],
    ],
  );
  const scoped = runChecks([rule("added-pattern", { patterns: ["AKIA"], paths: ["*.ts"] })], context(files));
  assert.deepEqual(
    scoped.map((f) => f.path),
    ["a.ts"],
  );
});

test("max-changed-lines reports once when the diff is over the limit", () => {
  const files = [{ filename: "a", additions: 3, deletions: 2 }];
  assert.equal(runChecks([rule("max-changed-lines", { max: 5 })], context(files)).length, 0);
  const [over] = runChecks([rule("max-changed-lines", { max: 4 })], context(files));
  assert.ok(over);
  assert.equal(over.path, "");
  assert.match(over.message, /5 行/);
});

test("rules without a check are left to the model", () => {
  const plain: Rule = { id: "p", title: "p", severity: "human", locked: false, body: "", source: "standard" };
  assert.deepEqual(runChecks([plain], context([{ filename: "a", additions: 1, deletions: 0 }])), []);
});

test("parseCheck rejects unknown checkers and invalid params", () => {
  assert.deepEqual(checkerNames().sort(), [
    "added-pattern",
    "author",
    "changed-paths",
    "ci-result",
    "complete-diff",
    "labels",
    "max-changed-lines",
    "shared-head",
    "unreadable-change",
  ]);
  assert.throws(() => parseCheck("nope", {}), /nope というチェッカーはない/);
  assert.throws(() => parseCheck("max-changed-lines", { max: -1 }), /max/);
  assert.throws(() => parseCheck("added-pattern", { patterns: ["("] }), /正規表現/);
  assert.throws(() => parseCheck(undefined, {}), /名前がない/);
});

test("parseCheck names the whole with when it is not an object", () => {
  assert.throws(() => parseCheck("max-changed-lines", "ten"), /with: /);
  assert.deepEqual(parseCheck("max-changed-lines", { max: 3 }), { name: "max-changed-lines", params: { max: 3 } });
});

test("a rule whose checker is gone fails instead of being skipped", () => {
  const ghost: Rule = {
    id: "g",
    title: "g",
    severity: "human",
    locked: false,
    body: "",
    source: "standard",
    check: { name: "removed-checker", params: {} },
  };
  assert.throws(() => runChecks([ghost], context([])), /rules\.g: removed-checker/);
});

test("addedLines reads hunk headers with and without counts, and only at the start of a line", () => {
  const patch = ["@@ -1 +1 @@", "+a", "@@ -10,12 +20,13 @@", "+b", "+@@ -1 +90 @@", "+c"].join("\n");
  assert.deepEqual(addedLines(patch), [
    { line: 1, text: "a" },
    { line: 20, text: "b" },
    { line: 21, text: "@@ -1 +90 @@" },
    { line: 22, text: "c" },
  ]);
});

test("a file or line needs to match only one of the globs or patterns", () => {
  const files: ChangedFile[] = [
    { filename: "src/a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+secret here" },
    { filename: "docs/b.md", additions: 1, deletions: 0 },
  ];
  const pattern = runChecks(
    [rule("added-pattern", { patterns: ["secret", "password"], paths: ["src/**", "lib/**"] })],
    context(files),
  );
  assert.deepEqual(pattern, [
    {
      rule_id: "added-pattern",
      path: "src/a.ts",
      line: 1,
      message: "禁止しているパターンを追加している",
      source: "check",
    },
  ]);
  const changed = runChecks([rule("changed-paths", { paths: ["docs/**", "lib/**"] })], context(files));
  assert.deepEqual(
    changed.map((f) => f.path),
    ["docs/b.md"],
  );
  const custom = runChecks([rule("added-pattern", { patterns: ["secret"], message: "鍵" })], context(files));
  assert.equal(custom[0]?.message, "鍵");
});

test("parseCheck explains what is wrong", () => {
  assert.throws(
    () => parseCheck("nope", {}),
    (error: Error) =>
      error.message ===
      "check: nope というチェッカーはない（changed-paths, added-pattern, max-changed-lines, complete-diff, labels, author, shared-head, unreadable-change, ci-result）",
  );
  assert.throws(
    () => parseCheck("changed-paths", { paths: [] }),
    (error: Error) => error.message.startsWith("check: changed-paths の with が不正（paths: "),
  );
  assert.throws(
    () => parseCheck("max-changed-lines", 5),
    (error: Error) => /^check: max-changed-lines の with が不正（with: .+）$/.test(error.message),
  );
  assert.throws(
    () => parseCheck("added-pattern", { patterns: [], paths: [""] }),
    (error: Error) => /（patterns: .+; paths\.0: .+）$/.test(error.message),
  );
  assert.deepEqual(parseCheck("changed-paths", { paths: ["a", "b"] }).params, { paths: ["a", "b"] });
});

test("complete-diff reports files without a patch and files GitHub did not list", () => {
  const files: ChangedFile[] = [
    { filename: "big.json", additions: 1, deletions: 0 },
    { filename: "gone.json", additions: 0, deletions: 1 },
    { filename: "logo.png", additions: 0, deletions: 0 },
    { filename: "a.ts", additions: 1, deletions: 0, patch: "+x" },
  ];
  const message = "差分が大きく、GitHub が差分の本文を返さないので、中身を確かめられない";
  assert.deepEqual(
    runChecks([rule("complete-diff", {})], context(files)).map((f) => [f.path, f.line, f.message]),
    [
      ["big.json", null, message],
      ["gone.json", null, message],
    ],
  );
  const listed = [{ filename: "a.ts", additions: 1, deletions: 0, patch: "+x" }];
  assert.deepEqual(runChecks([rule("complete-diff", {})], { ...context(listed), changedFiles: 1 }), []);
  assert.deepEqual(
    runChecks([rule("complete-diff", {})], { ...context(listed), changedFiles: 2 }).map((f) => [f.path, f.message]),
    [["", "変更したファイルが 2 件あり、GitHub から取れたのは 1 件だけなので、残りを確かめられない"]],
  );
  assert.deepEqual(
    runChecks([rule("complete-diff", {})], { ...context(files.slice(0, 1)), changedFiles: 2 }).map((f) => f.path),
    ["", "big.json"],
  );
});

test("labels reports each listed label the PR carries", () => {
  const labelled = { ...context([]), labels: ["bug", "approve-gate/human", "wip"] };
  assert.deepEqual(
    runChecks([rule("labels", { names: ["approve-gate/human", "wip", "absent"] })], labelled).map((f) => [
      f.path,
      f.line,
      f.message,
    ]),
    [
      ["", null, "ラベル approve-gate/human が付いている"],
      ["", null, "ラベル wip が付いている"],
    ],
  );
  assert.deepEqual(runChecks([rule("labels", { names: ["absent"] })], labelled), []);
  assert.equal(runChecks([rule("labels", { names: ["wip"], message: "WIP" })], labelled)[0]?.message, "WIP");
  assert.throws(() => parseCheck("labels", { names: [] }), /names/);
  assert.throws(() => parseCheck("labels", { names: [""] }), /names\.0/);
  assert.deepEqual(parseCheck("labels", { names: ["x"] }).params, { names: ["x"], sticky: false });
});

const event = (action: LabelEvent["action"], actor: string | null, actorType: string | null = "User", label = "h") => ({
  action,
  label,
  actor,
  actorType,
});

test("a request for a human stays until someone other than the author or a bot takes the label off", () => {
  const still = (events: LabelEvent[]) => stillRequested("h", events, "Author");
  assert.equal(still([]), false);
  assert.equal(still([event("labeled", "reviewer")]), true);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "author")]), true);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "helper[bot]", "Bot")]), true);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", null, null)]), true);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "reviewer")]), false);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "other")]), false);
  assert.equal(still([event("labeled", "helper[bot]", "Bot"), event("unlabeled", "AUTHOR")]), true);
  assert.equal(still([event("labeled", null, null)]), true);

  assert.equal(still([event("labeled", "AUTHOR")]), false);
  assert.equal(still([event("labeled", "author"), event("unlabeled", "author")]), false);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "author"), event("labeled", "author")]), true);
  assert.equal(
    still([event("labeled", "reviewer"), event("unlabeled", "reviewer"), event("labeled", "author")]),
    false,
  );
  assert.equal(
    still([
      event("labeled", "reviewer"),
      event("unlabeled", "reviewer"),
      event("labeled", "x"),
      event("unlabeled", "author"),
    ]),
    true,
  );

  assert.equal(still([event("labeled", "reviewer", "User", "other")]), false);
  assert.equal(still([event("labeled", "reviewer"), event("unlabeled", "reviewer", "User", "other")]), true);
});

test("a sticky label still counts after the author takes it off; a plain one does not", () => {
  const removed = {
    ...context([]),
    author: "author",
    labels: ["wip"],
    labelEvents: [
      event("labeled", "reviewer"),
      event("unlabeled", "author"),
      event("labeled", "reviewer", "User", "wip"),
    ],
  };
  const sticky = runChecks([rule("labels", { names: ["h", "wip", "absent"], sticky: true, message: "M" })], removed);
  assert.deepEqual(
    sticky.map((f) => [f.path, f.line, f.message]),
    [
      [
        "",
        null,
        "ラベル h は外されているが、付けたのが作者以外で、外したのが作者か Bot なので、人のレビューの依頼は残っている。取り消すには、作者以外の人がラベルを付けてから外す",
      ],
      ["", null, "M"],
    ],
  );
  assert.deepEqual(
    runChecks([rule("labels", { names: ["h", "wip"] })], removed).map((f) => f.message),
    ["ラベル wip が付いている"],
  );
  assert.deepEqual(runChecks([rule("labels", { names: ["h"], sticky: false })], removed), []);
});

test("author reports once with every condition the PR meets", () => {
  const pr = { ...context([]), author: "Renovate[bot]", authorType: "Bot", headRef: "claude/fix-1", fork: true };
  const messages = (params: unknown, ctx = pr) => runChecks([rule("author", params)], ctx).map((f) => f.message);
  assert.deepEqual(messages({ logins: ["renovate[bot]"], types: ["Bot"], fork: true, branches: ["claude/**"] }), [
    "作者が Renovate[bot]、作者の種類が Bot、fork からの PR、ブランチが claude/fix-1",
  ]);
  assert.deepEqual(messages({ logins: ["someone"], types: ["User"], branches: ["main"] }), []);
  assert.deepEqual(messages({ fork: true }, { ...pr, fork: false }), []);
  assert.deepEqual(messages({ types: ["Organization", "Bot"] }), ["作者の種類が Bot"]);
  assert.deepEqual(messages({ branches: ["x", "claude/*"] }), ["ブランチが claude/fix-1"]);
  assert.deepEqual(messages({ logins: ["x", "RENOVATE[BOT]"], message: "bot" }), ["bot"]);
  const [hit] = runChecks([rule("author", { fork: true })], pr);
  assert.deepEqual(hit, { rule_id: "author", path: "", line: null, message: "fork からの PR", source: "check" });
});

test("author needs at least one condition and rejects empty lists", () => {
  assert.throws(() => parseCheck("author", {}), /logins・types・fork・branches のどれかを指定する/);
  assert.throws(() => parseCheck("author", { message: "m" }), /どれか/);
  assert.throws(() => parseCheck("author", { fork: false }), /fork/);
  assert.throws(() => parseCheck("author", { logins: [] }), /logins/);
  assert.throws(() => parseCheck("author", { logins: [""] }), /logins\.0/);
  assert.throws(() => parseCheck("author", { types: [] }), /types/);
  assert.throws(() => parseCheck("author", { types: ["Robot"] }), /types\.0/);
  assert.throws(() => parseCheck("author", { branches: [] }), /branches/);
  assert.throws(() => parseCheck("author", { branches: [""] }), /branches\.0/);
  for (const params of [{ logins: ["a"] }, { types: ["Bot"] }, { fork: true }, { branches: ["a"] }])
    assert.deepEqual(parseCheck("author", params).params, params);
});

test("shared-head reports the other open PRs that use the same head commit", () => {
  const alone = context([]);
  assert.deepEqual(runChecks([rule("shared-head", {})], alone), []);
  assert.deepEqual(runChecks([rule("shared-head", {})], { ...alone, sharedWith: [4, 9] }), [
    {
      rule_id: "shared-head",
      path: "",
      line: null,
      message: "head のコミットを #4、#9 も使っている。check run はコミットに付くので、PR ごとに判定を分けられない",
      source: "check",
    },
  ]);
});

test("unreadable-change reports files whose content the diff does not show", () => {
  const blob = "0123456789abcdef0123456789abcdef01234567";
  const pointer = `Subproject commit ${blob}`;
  const files: ChangedFile[] = [
    { filename: "logo.png", status: "added", sha: blob, additions: 0, deletions: 0 },
    { filename: "tool.bin", status: "modified", sha: blob, additions: 0, deletions: 0 },
    { filename: "run.sh", status: "changed", sha: blob, additions: 0, deletions: 0 },
    { filename: "unknown", additions: 0, deletions: 0 },
    { filename: "vendor/lib", status: "modified", additions: 1, deletions: 1, patch: `@@ -1 +1 @@\n-old\n+${pointer}` },
    { filename: "moved.ts", previous_filename: "old.ts", status: "renamed", sha: blob, additions: 0, deletions: 0 },
    { filename: "gone.png", status: "removed", sha: blob, additions: 0, deletions: 0 },
    {
      filename: ".gitkeep",
      status: "added",
      sha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
      additions: 0,
      deletions: 0,
    },
    { filename: "big.json", status: "modified", sha: blob, additions: 9000, deletions: 0 },
    { filename: "shrunk.json", status: "modified", sha: blob, additions: 0, deletions: 9000 },
    { filename: "swapped.json", status: "modified", sha: blob, additions: 7, deletions: 7 },
    { filename: "a.ts", status: "modified", sha: blob, additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" },
    { filename: "empty.patch", status: "modified", sha: blob, additions: 0, deletions: 0, patch: "" },
    {
      filename: "notes.md",
      status: "modified",
      additions: 3,
      deletions: 1,
      patch: `@@ -1 +1,3 @@\n-${pointer}\n+see ${pointer}\n+${pointer} now\n+Subproject commit 0123`,
    },
  ];
  const found = runChecks([rule("unreadable-change", {})], context(files));
  const binary = "バイナリの追加や差し替え、またはモードの変更で、差分の本文がない。中身を確かめられない";
  assert.deepEqual(
    found.map((f) => [f.path, f.line, f.message]),
    [
      ["logo.png", null, binary],
      ["tool.bin", null, binary],
      ["run.sh", null, binary],
      ["unknown", null, binary],
      ["vendor/lib", null, "サブモジュールの指すコミットを変えている。取り込まれる中身はこの差分に出ない"],
    ],
  );
});

test("unreadable-change leaves out the paths a repository allows", () => {
  const files: ChangedFile[] = [
    { filename: "docs/img/a.png", status: "added", additions: 0, deletions: 0 },
    { filename: "docs/b.pdf", status: "added", additions: 0, deletions: 0 },
    { filename: "src/c.png", status: "added", additions: 0, deletions: 0 },
    {
      filename: "third_party/x",
      additions: 1,
      deletions: 0,
      patch: `@@ -0,0 +1 @@\n+Subproject commit ${"a".repeat(40)}`,
    },
  ];
  const found = runChecks([rule("unreadable-change", { allow: ["docs/img/**", "third_party/*"] })], context(files));
  assert.deepEqual(
    found.map((f) => f.path),
    ["docs/b.pdf", "src/c.png"],
  );
  assert.throws(() => parseCheck("unreadable-change", { allow: [""] }), /allow/);
  assert.deepEqual(parseCheck("unreadable-change", undefined), {
    name: "unreadable-change",
    params: { allow: [] },
  });
});

const plan = { workflow: "ci.yml", jobs: ["plan-*", "extra"], title: "plan-result" };
const reported = (value: unknown, title = "plan-result") => ({ title, message: JSON.stringify(value) });
const same = { version: 1, hasChanges: false, risk: "LOW", reasons: [] };
const ciJob = (values: Partial<CiJob> = {}): CiJob => ({
  workflow: "ci.yml",
  name: "plan-aws",
  conclusion: "success",
  results: [reported(same)],
  ...values,
});
const ciMessages = (ci: CiJob[], fork = false) =>
  runChecks([rule("ci-result", plan)], { ...context([]), ci, fork }).map((finding) => {
    assert.deepEqual([finding.path, finding.line], ["", null]);
    return finding.message;
  });

test("ci-result passes when every matching job reports exactly one harmless result", () => {
  assert.deepEqual(ciMessages([ciJob()]), []);
  const others = [
    ciJob({ name: "extra", results: [reported(same), reported("noise", "other")] }),
    ciJob({ name: "plan-gcp", conclusion: "skipped", results: [] }),
    ciJob({ name: "lint", conclusion: "failure", results: [] }),
    ciJob({ workflow: "other.yml", conclusion: "failure" }),
  ];
  assert.deepEqual(ciMessages([ciJob(), ...others]), []);
});

test("ci-result reports changes and risk with the reasons the job gave", () => {
  const message = (value: object) => ciMessages([ciJob({ results: [reported({ ...same, ...value })] })]);
  assert.deepEqual(message({ hasChanges: true }), ["plan-aws に差分がある（リスク LOW）"]);
  assert.deepEqual(message({ hasChanges: true, risk: "HIGH", reasons: ["削除:\n\n### a", "b"] }), [
    "plan-aws に差分がある（リスク HIGH）: 削除: ### a、b",
  ]);
  assert.deepEqual(message({ risk: "HIGH", reasons: ["x".repeat(201)] }), [
    `plan-aws のリスクが HIGH: ${"x".repeat(200)}`,
  ]);
  const many = (count: number) => message({ risk: "HIGH", reasons: Array.from({ length: count }, (_, i) => `r${i}`) });
  const ten = "r0、r1、r2、r3、r4、r5、r6、r7、r8、r9";
  assert.deepEqual(many(10), [`plan-aws のリスクが HIGH: ${ten}`]);
  assert.deepEqual(many(12), [`plan-aws のリスクが HIGH: ${ten}、ほか 2 件`]);
});

test("ci-result hands over when a result is missing, repeated or unreadable", () => {
  const message = (values: Partial<CiJob>) => ciMessages([ciJob(values)]);
  assert.deepEqual(message({ conclusion: "failure" }), ["plan-aws が成功していない（failure）"]);
  assert.deepEqual(message({ results: [reported(same, "other")] }), ["plan-aws が結果（plan-result）を出していない"]);
  assert.deepEqual(message({ results: [reported(same), reported(same)] }), [
    "plan-aws の結果（plan-result）が 2 件以上あり、どれが正しいか分からない",
  ]);
  const unreadable = ["plan-aws の結果（plan-result）を読めない"];
  assert.deepEqual(message({ results: [{ title: "plan-result", message: "{" }] }), unreadable);
  for (const broken of [{ version: 2 }, { hasChanges: "false" }, { risk: "MEDIUM" }, { reasons: [1] }])
    assert.deepEqual(message({ results: [reported({ ...same, ...broken })] }), unreadable);
});

test("ci-result hands over when no job reported and for forks", () => {
  const none = ["ci.yml に、結果を出した job（plan-*、extra）がない"];
  assert.deepEqual(ciMessages([]), none);
  assert.deepEqual(ciMessages([ciJob({ conclusion: "skipped" })]), none);
  assert.deepEqual(ciMessages([ciJob()], true), [
    "fork の PR では、CI が終わったことが gate に届かないので、CI の結果を使えない",
  ]);
});

test("ci-result needs a workflow, jobs and a title", () => {
  assert.throws(() => parseCheck("ci-result", { ...plan, workflow: "" }), /workflow/);
  assert.throws(() => parseCheck("ci-result", { ...plan, jobs: [] }), /jobs/);
  assert.throws(() => parseCheck("ci-result", { ...plan, jobs: [""] }), /jobs\.0/);
  assert.throws(() => parseCheck("ci-result", { ...plan, title: "" }), /title/);
  assert.deepEqual(ciParams(rule("ci-result", plan)), plan);
  assert.equal(ciParams(rule("shared-head", {})), null);
});
