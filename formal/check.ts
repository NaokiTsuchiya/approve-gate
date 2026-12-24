import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const TLA2TOOLS = {
  url: "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
  sha256: "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88",
};
const TRACES = 500;

const DIR = import.meta.dirname;
const CACHE = join(DIR, ".cache");
const JAR = join(CACHE, "tla2tools.jar");

async function fetchJar(): Promise<void> {
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  if (existsSync(JAR) && digest(readFileSync(JAR)) === TLA2TOOLS.sha256) return;
  const response = await fetch(TLA2TOOLS.url);
  if (!response.ok) throw new Error(`${TLA2TOOLS.url}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (digest(bytes) !== TLA2TOOLS.sha256)
    throw new Error(`${TLA2TOOLS.url}: sha256 が ${digest(bytes)} で、決めた値と違う`);
  writeFileSync(JAR, bytes);
}

mkdirSync(CACHE, { recursive: true });
await fetchJar();
// fakes の MSW は読み込んだ時点で fetch を差し替えるので、jar を取った後に読み込む
const { BASES, COMMITS, MAX_CHANGES, MAX_FAULTS, record, tracesModule } = await import("./traces.ts");

const INVARIANTS = ["PassingWasJudged", "PassingIsCurrent", "ApprovalIsCurrent", "NeverStuck"];

interface Model {
  name: string;
  module?: string;
  workers?: string[];
  maxChanges: number;
  maxFaults: number;
  weaken?: string;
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
    name: "開き直した PR を判定し直さない",
    weaken: "trust-reopened",
    maxChanges: 3,
    maxFaults: 0,
    violates: "PassingIsCurrent",
  },
];

const FULL: Model = { name: "実装どおり", maxChanges: 3, maxFaults: 1 };

const set = (values: readonly string[]) => `{${values.map((value) => JSON.stringify(value)).join(", ")}}`;

function config(model: Model): string {
  const conformance = model.module === "Conformance";
  const invariants = model.violates ? [model.violates] : INVARIANTS;
  return [
    conformance ? "INIT ConformanceInit\nNEXT ConformanceNext" : "SPECIFICATION Spec",
    "CONSTANTS",
    `  Commits = ${set(conformance ? COMMITS : COMMITS.slice(0, 2))}`,
    `  Bases = ${set(BASES)}`,
    `  Workers = ${set(model.workers ?? ["w1"])}`,
    `  MaxChanges = ${model.maxChanges}`,
    `  MaxFaults = ${model.maxFaults}`,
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
  const args = ["-XX:+UseParallelGC", "-cp", JAR, "tlc2.TLC", "-workers", String(workers), module];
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
};
const results = [await check(conformance, 0, cores)];
if (!process.argv.includes("--conformance")) {
  results.push(...(await Promise.all(WEAKENED.map((model, i) => check(model, i + 1, 1)))));
  results.push(await check(FULL, WEAKENED.length + 1, cores));
}
if (results.includes(false)) process.exitCode = 1;
