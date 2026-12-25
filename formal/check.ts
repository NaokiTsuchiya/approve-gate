import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { CACHE, JAR } from "./tlc.ts";
import { BASES, COMMITS, MAX_CHANGES, MAX_FAULTS, record, tracesModule } from "./traces.ts";

const TRACES = 500;

const DIR = import.meta.dirname;

const INVARIANTS = ["PassingWasJudged", "PassingIsCurrent", "ApprovalIsCurrent", "NeverStuck"];

interface Model {
  name: string;
  module?: "Conformance" | "Unbounded";
  workers?: string[];
  maxChanges: number;
  maxFaults: number;
  weaken?: string;
  ci?: boolean[];
  bases?: number;
  invariants?: string[];
  violates?: string;
}

const WEAKENED: Model[] = [
  { name: "直列にしない", workers: ["w1", "w2"], maxChanges: 1, maxFaults: 0, violates: "PassingIsCurrent" },
  {
    name: "差分のコミットを確かめない",
    weaken: "unpinned-files",
    maxChanges: 2,
    maxFaults: 0,
    violates: "PassingWasJudged",
  },
  {
    name: "draft を neutral で閉じる",
    weaken: "draft-neutral",
    maxChanges: 1,
    maxFaults: 0,
    violates: "PassingWasJudged",
  },
  {
    name: "戻ってきたコミットを判定し直さない",
    weaken: "trust-returned-head",
    maxChanges: 3,
    maxFaults: 0,
    violates: "PassingIsCurrent",
  },
  {
    name: "CI を待つ間、前の承認を残す",
    weaken: "approved-while-waiting",
    ci: [true],
    maxChanges: 2,
    maxFaults: 0,
    violates: "ApprovalIsCurrent",
  },
  {
    name: "走り直した CI の結果で判定し直さない",
    weaken: "trust-ci-rerun",
    ci: [true],
    maxChanges: 3,
    maxFaults: 0,
    violates: "PassingIsCurrent",
  },
  {
    name: "飛ばす配信で approve を取り下げない",
    weaken: "unsettled-skip",
    ci: [true],
    bases: 1,
    maxChanges: 3,
    maxFaults: 2,
    violates: "ApprovalIsCurrent",
  },
  {
    name: "開き直した PR を判定し直さない",
    weaken: "trust-reopened",
    maxChanges: 3,
    maxFaults: 0,
    violates: "PassingIsCurrent",
  },
];

const UNLIMITED = 1_000_000;
const FULL: Model[] = [
  { name: "実装どおり、回数の上限なし", bases: 2, ci: [false] },
  { name: "CI の結果を使う設定、回数の上限なし", bases: 1, ci: [true] },
].map((model) => ({ ...model, module: "Unbounded", maxChanges: UNLIMITED, maxFaults: UNLIMITED }));

const set = (values: readonly string[]) => `{${values.map((value) => JSON.stringify(value)).join(", ")}}`;

function config(model: Model): string {
  const conformance = model.module === "Conformance";
  const behavior = {
    ApproveGate: "SPECIFICATION Spec",
    Conformance: "INIT ConformanceInit\nNEXT ConformanceNext",
    Unbounded: "INIT UnboundedInit\nNEXT UnboundedNext\nVIEW Same",
  }[model.module ?? "ApproveGate"];
  const invariants = model.violates ? [model.violates] : INVARIANTS;
  return [
    behavior,
    "CONSTANTS",
    `  Commits = ${set(conformance ? COMMITS : COMMITS.slice(0, 2))}`,
    `  Bases = ${set(BASES.slice(0, model.bases))}`,
    `  Workers = ${set(model.workers ?? ["w1"])}`,
    `  MaxChanges = ${model.maxChanges}`,
    `  MaxFaults = ${model.maxFaults}`,
    `  CiModes = {${(model.ci ?? [false]).map((ci) => String(ci).toUpperCase()).join(", ")}}`,
    `  Weaken = ${set(model.weaken ? [model.weaken] : [])}`,
    `INVARIANTS ${invariants.join(" ")}`,
    `CHECK_DEADLOCK ${conformance ? "TRUE" : "FALSE"}`,
    "",
  ].join("\n");
}

async function check(model: Model, index: number, workers: number): Promise<boolean> {
  const dir = join(CACHE, `run-${index}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const module = model.module ?? "ApproveGate";
  for (const file of new Set(["ApproveGate", module])) copyFileSync(join(DIR, `${file}.tla`), join(dir, `${file}.tla`));
  if (module === "Conformance") copyFileSync(join(CACHE, "Traces.tla"), join(dir, "Traces.tla"));
  writeFileSync(join(dir, `${module}.cfg`), config(model));

  const started = performance.now();
  const args = [
    "-XX:+UseParallelGC",
    `-Djava.io.tmpdir=${dir}`,
    "-cp",
    JAR,
    "tlc2.TLC",
    "-workers",
    String(workers),
    module,
  ];
  const java = spawn("java", args, { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
  let output = "";
  java.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => java.on("error", reject).on("close", resolve));

  const ok = model.violates
    ? code === 12 && output.includes(`Invariant ${model.violates} is violated`)
    : code === 0 && output.includes("No error has been found");
  const states = /^\d+ states generated, (\d+) distinct states found/m.exec(output)?.[1] ?? "?";
  const seconds = Math.round((performance.now() - started) / 1000);
  const expected = model.violates ? `${model.violates} の反例が出る` : "すべての不変条件が成り立つ";
  console.log(`${ok ? "ok" : "NG"}  ${model.name}: ${expected}（${states} 状態、${seconds} 秒）`);
  if (ok) rmSync(dir, { recursive: true });
  else console.log(output);
  return ok;
}

const traces = [];
for (let seed = 0; seed < TRACES; seed++) traces.push(await record(seed));
writeFileSync(join(CACHE, "Traces.tla"), tracesModule(traces));
const acts = Map.groupBy(
  traces.flatMap((trace) => trace.steps),
  (step) => step.act,
);
console.log(`記録した動き: ${[...acts].map(([act, steps]) => `${act} ${steps.length}`).join(", ")}`);

const cores = availableParallelism();
const conformance: Model = {
  name: `実装の記録 ${TRACES} 本が仕様に沿う`,
  module: "Conformance",
  maxChanges: MAX_CHANGES,
  maxFaults: MAX_FAULTS,
  ci: [true, false],
};
const results = [await check(conformance, 0, cores)];
if (!process.argv.includes("--conformance")) {
  results.push(...(await Promise.all(WEAKENED.map((model, i) => check(model, i + 1, 1)))));
  for (const [i, model] of FULL.entries()) results.push(await check(model, WEAKENED.length + 1 + i, cores));
}
if (results.includes(false)) process.exitCode = 1;
