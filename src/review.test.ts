import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSystemPrompt, buildUserPrompt, costUsd } from "./review.ts";

test("system prompt lists every rule with its id and severity", () => {
  const prompt = buildSystemPrompt([
    { id: "r1", title: "T", severity: "human", locked: false, body: "B", source: "standard" },
  ]);
  assert.match(prompt, /<rule id="r1" severity="human">\n# T\nB\n<\/rule>/);
});

test("user prompt marks renames and missing patches", () => {
  const prompt = buildUserPrompt({
    repository: "o/r",
    number: 1,
    title: "t",
    body: "",
    author: "a",
    baseRef: "main",
    files: [{ filename: "b.ts", previous_filename: "a.ts", additions: 0, deletions: 0 }],
  });
  assert.match(prompt, /# a\.ts -> b\.ts\n\(差分なし、またはバイナリ\)/);
});

test("cost counts cache reads and writes separately", () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 100_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 1_000_000,
  } as never;
  assert.equal(costUsd(usage), 4 + 2 + 0.2);
});
