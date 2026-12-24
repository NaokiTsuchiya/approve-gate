import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BOT,
  findReport,
  MARKER,
  type Mutant,
  parseLcov,
  percent,
  renderComment,
  renderCoverage,
  renderMutation,
} from "./report.ts";

const lcov = [
  "TN:",
  "SF:/repo/src/z.ts",
  "FN:1,run",
  "FNF:2",
  "FNH:1",
  "BRF:4",
  "BRH:3",
  "LF:10",
  "LH:9",
  "end_of_record",
  "TN:",
  "SF:scripts/ci/a.ts",
  "LF:1",
  "LH:1",
  "end_of_record",
  "",
].join("\n");

test("lcov records become per-file ratios sorted by path, relative to the root", () => {
  assert.deepEqual(parseLcov(lcov, "/repo"), [
    {
      file: "scripts/ci/a.ts",
      lines: { hit: 1, found: 1 },
      branches: { hit: 0, found: 0 },
      functions: { hit: 0, found: 0 },
    },
    {
      file: "src/z.ts",
      lines: { hit: 9, found: 10 },
      branches: { hit: 3, found: 4 },
      functions: { hit: 1, found: 2 },
    },
  ]);
  assert.deepEqual(
    parseLcov(lcov, "/rep").map((f) => f.file),
    ["/repo/src/z.ts", "scripts/ci/a.ts"],
  );
  assert.deepEqual(parseLcov("", "/repo"), []);
});

test("lcov counts are read from whole lines only", () => {
  const [file] = parseLcov("XSF:b.ts\nSF:a.ts\nXLF:7\nLF:3x\nLF:2\nLH:1\nend_of_record\n", "/");
  assert.deepEqual(file?.lines, { hit: 1, found: 2 });
  assert.equal(file?.file, "a.ts");
  assert.deepEqual(
    parseLcov("SF:x/end_of_record\nLF:1\nend_of_recordX\nLH:1\nend_of_record\n", "/").map((f) => [f.file, f.lines]),
    [["x/end_of_record", { hit: 1, found: 1 }]],
  );
});

test("percentages round down so that 100% means everything", () => {
  assert.equal(percent({ hit: 1, found: 1 }), "100.00%");
  assert.equal(percent({ hit: 99999, found: 100000 }), "99.99%");
  assert.equal(percent({ hit: 1, found: 3 }), "33.33%");
  assert.equal(percent({ hit: 0, found: 0 }), "—");
});

test("coverage is a total row and a folded per-file table", () => {
  assert.equal(
    renderCoverage(parseLcov(lcov, "/repo")),
    [
      "### カバレッジ",
      "",
      "| | Lines | Branches | Functions |",
      "| --- | --- | --- | --- |",
      "| 合計 | 90.90% (10/11) | 75.00% (3/4) | 50.00% (1/2) |",
      "",
      "<details><summary>ファイル別 (2)</summary>",
      "",
      "| | Lines | Branches | Functions |",
      "| --- | --- | --- | --- |",
      "| `scripts/ci/a.ts` | 100.00% (1/1) | — (0/0) | — (0/0) |",
      "| `src/z.ts` | 90.00% (9/10) | 75.00% (3/4) | 50.00% (1/2) |",
      "",
      "</details>",
    ].join("\n"),
  );
});

const mutant = (status: string, line: number, replacement?: string): Mutant => ({
  status,
  mutatorName: "StringLiteral",
  location: { start: { line } },
  ...(replacement === undefined ? {} : { replacement }),
});

test("a mutation run without survivors shows the score, scope and status counts", () => {
  const files = {
    "src/b.ts": {
      mutants: [mutant("Killed", 1), mutant("Timeout", 2), mutant("CompileError", 3), mutant("Ignored", 4)],
    },
    "src/a.ts": { mutants: [mutant("Killed", 5), mutant("RuntimeError", 6), mutant("Pending", 7)] },
  };
  assert.equal(
    renderMutation({ files }, "src/a.ts:3-3,src/a.ts:8-10,src/b.ts"),
    [
      "### ミューテーション",
      "",
      "スコア **100.00%**（対象: 差分から選んだ 2 ファイル、変異 7 件）",
      "",
      "| Killed | Timeout | Survived | NoCoverage | CompileError | RuntimeError | Ignored |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| 2 | 1 | 0 | 0 | 1 | 1 | 1 |",
    ].join("\n"),
  );
  assert.match(renderMutation({ files: {} }, ""), /スコア \*\*—\*\*（対象: 全体、変異 0 件）/);
});

test("undetected mutants are listed by file and line, up to twenty", () => {
  const files = {
    "src/b.ts": { mutants: [mutant("Survived", 9, "``"), mutant("Killed", 1)] },
    "src/a.ts": {
      mutants: [mutant("NoCoverage", 3), ...Array.from({ length: 20 }, (_, i) => mutant("Survived", 10 + i, "x"))],
    },
  };
  const rendered = renderMutation({ files }, "");
  assert.ok(
    rendered.startsWith(
      [
        "### ミューテーション",
        "",
        "スコア **4.34%**（対象: 全体、変異 23 件）",
        "",
        "| Killed | Timeout | Survived | NoCoverage | CompileError | RuntimeError | Ignored |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| 1 | 0 | 21 | 1 | 0 | 0 | 0 |",
        "",
        "<details open><summary>検出されなかった変異 (22)</summary>",
        "",
        "- `src/a.ts:3` StringLiteral (NoCoverage)",
        "- `src/a.ts:10` StringLiteral: `x` (Survived)",
      ].join("\n"),
    ),
    rendered,
  );
  assert.ok(
    rendered.endsWith(["- `src/a.ts:28` StringLiteral: `x` (Survived)", "- ほか 2 件", "", "</details>"].join("\n")),
    rendered,
  );
  assert.equal(rendered.split("\n").filter((line) => line.startsWith("- `")).length, 20);

  const exactly = Array.from({ length: 20 }, (_, i) => mutant("Survived", 10 + i, "x"));
  const twenty = renderMutation({ files: { "src/a.ts": { mutants: exactly } } }, "").split("\n");
  assert.equal(twenty.at(-3), "- `src/a.ts:29` StringLiteral: `x` (Survived)");
  assert.equal(twenty.filter((line) => line.startsWith("- `")).length, 20);
  assert.ok(!twenty.some((line) => line.startsWith("- ほか")));

  const few = renderMutation({ files: { "src/b.ts": files["src/b.ts"] } }, "");
  assert.ok(few.endsWith("- `src/b.ts:9` StringLiteral: `''` (Survived)\n\n</details>"), few);
});

test("the comment starts with the marker and explains missing sections", () => {
  assert.equal(
    renderComment({
      sha: "0123456789abcdef",
      coverage: "### カバレッジ\n\nok",
      testResult: "success",
      mutation: "",
      mutationResult: "skipped",
    }),
    [
      MARKER,
      "## テスト結果 (0123456)",
      "",
      "### カバレッジ",
      "",
      "ok",
      "",
      "### ミューテーション",
      "",
      "変更が結果を変えないため実行していません。",
      "",
    ].join("\n"),
  );
  assert.match(
    renderComment({ sha: "", coverage: "", testResult: "failure", mutation: "m", mutationResult: "failure" }),
    /### カバレッジ\n\n結果がありません（job: failure）。\n\nm\n$/,
  );
  assert.equal(MARKER, "<!-- approve-gate:test-report -->");
});

test("only this workflow's own comment is updated", () => {
  const ours = `${MARKER}\nold`;
  assert.equal(
    findReport([
      { id: 1, body: ours, user: null },
      { id: 2, body: ours, user: { login: "someone" } },
      { id: 3, user: { login: BOT } },
      { id: 4, body: `quote ${MARKER}`, user: { login: BOT } },
      { id: 5, body: ours, user: { login: BOT } },
      { id: 6, body: ours, user: { login: BOT } },
    ]),
    5,
  );
  assert.equal(findReport([]), undefined);
  assert.equal(BOT, "github-actions[bot]");
});
