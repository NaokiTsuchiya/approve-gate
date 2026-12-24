export const MARKER = "<!-- approve-gate:test-report -->";
export const BOT = "github-actions[bot]";

export type Ratio = { readonly hit: number; readonly found: number };
export type FileCoverage = {
  readonly file: string;
  readonly lines: Ratio;
  readonly branches: Ratio;
  readonly functions: Ratio;
};

function count(record: string, key: string): number {
  return Number(record.match(new RegExp(`^${key}:(\\d+)$`, "m"))?.[1] ?? 0);
}

export function parseLcov(lcov: string, root: string): FileCoverage[] {
  return lcov
    .split(/^end_of_record$/m)
    .flatMap((record) => {
      const source = record.match(/^SF:(.+)/m)?.[1];
      if (source === undefined) return [];
      return [
        {
          file: source.startsWith(`${root}/`) ? source.slice(root.length + 1) : source,
          lines: { hit: count(record, "LH"), found: count(record, "LF") },
          branches: { hit: count(record, "BRH"), found: count(record, "BRF") },
          functions: { hit: count(record, "FNH"), found: count(record, "FNF") },
        },
      ];
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

export function percent({ hit, found }: Ratio): string {
  if (found === 0) return "—";
  return `${(Math.floor((hit * 10000) / found) / 100).toFixed(2)}%`;
}

const ratio = (r: Ratio) => `${percent(r)} (${r.hit}/${r.found})`;
const sum = (ratios: readonly Ratio[]): Ratio => ({
  hit: ratios.reduce((total, r) => total + r.hit, 0),
  found: ratios.reduce((total, r) => total + r.found, 0),
});

export function renderCoverage(files: readonly FileCoverage[]): string {
  const row = (name: string, c: Omit<FileCoverage, "file">) =>
    `| ${name} | ${ratio(c.lines)} | ${ratio(c.branches)} | ${ratio(c.functions)} |`;
  const header = ["| | Lines | Branches | Functions |", "| --- | --- | --- | --- |"];
  const total = {
    lines: sum(files.map((f) => f.lines)),
    branches: sum(files.map((f) => f.branches)),
    functions: sum(files.map((f) => f.functions)),
  };
  return [
    "### カバレッジ",
    "",
    ...header,
    row("合計", total),
    "",
    `<details><summary>ファイル別 (${files.length})</summary>`,
    "",
    ...header,
    ...files.map((f) => row(`\`${f.file}\``, f)),
    "",
    "</details>",
  ].join("\n");
}

export type Mutant = {
  readonly status: string;
  readonly mutatorName: string;
  readonly replacement?: string;
  readonly location: { readonly start: { readonly line: number } };
};
export type MutationReport = { readonly files: Readonly<Record<string, { readonly mutants: readonly Mutant[] }>> };

const DETECTED = ["Killed", "Timeout"];
const UNDETECTED = ["Survived", "NoCoverage"];
const STATUSES = [...DETECTED, ...UNDETECTED, "CompileError", "RuntimeError", "Ignored"];
const LISTED_SURVIVORS = 20;

export function renderMutation(report: MutationReport, targets: string): string {
  const mutants = Object.entries(report.files)
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([file, { mutants }]) => mutants.map((mutant) => ({ file, ...mutant })));
  const tally = (statuses: readonly string[]) => mutants.filter((m) => statuses.includes(m.status)).length;
  const detected = tally(DETECTED);
  const survivors = mutants.filter((m) => UNDETECTED.includes(m.status));
  const files = new Set(targets.split(",").map((target) => target.split(":")[0]));
  const scope = targets === "" ? "全体" : `差分から選んだ ${files.size} ファイル`;
  const lines = [
    "### ミューテーション",
    "",
    `スコア **${percent({ hit: detected, found: detected + survivors.length })}**（対象: ${scope}、変異 ${mutants.length} 件）`,
    "",
    `| ${STATUSES.join(" | ")} |`,
    `| ${STATUSES.map(() => "---").join(" | ")} |`,
    `| ${STATUSES.map((status) => tally([status])).join(" | ")} |`,
  ];
  if (survivors.length > 0) {
    lines.push(
      "",
      `<details open><summary>検出されなかった変異 (${survivors.length})</summary>`,
      "",
      ...survivors
        .slice(0, LISTED_SURVIVORS)
        .map(
          (m) =>
            `- \`${m.file}:${m.location.start.line}\` ${m.mutatorName}${m.replacement === undefined ? "" : `: \`${m.replacement.replaceAll("`", "'")}\``} (${m.status})`,
        ),
      ...(survivors.length > LISTED_SURVIVORS ? [`- ほか ${survivors.length - LISTED_SURVIVORS} 件`] : []),
      "",
      "</details>",
    );
  }
  return lines.join("\n");
}

export type CommentInput = {
  readonly sha: string;
  readonly coverage: string;
  readonly testResult: string;
  readonly mutation: string;
  readonly mutationResult: string;
};

function section(title: string, body: string, result: string): string {
  if (body !== "") return body;
  if (result === "skipped") return `### ${title}\n\n変更が結果を変えないため実行していません。`;
  return `### ${title}\n\n結果がありません（job: ${result}）。`;
}

export function renderComment(input: CommentInput): string {
  return [
    MARKER,
    `## テスト結果 (${input.sha.slice(0, 7)})`,
    "",
    section("カバレッジ", input.coverage, input.testResult),
    "",
    section("ミューテーション", input.mutation, input.mutationResult),
    "",
  ].join("\n");
}

export type IssueComment = {
  readonly id: number;
  readonly body?: string;
  readonly user: { readonly login: string } | null;
};

export function findReport(comments: readonly IssueComment[]): number | undefined {
  return comments.find((c) => c.user?.login === BOT && c.body?.startsWith(MARKER))?.id;
}
