import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import type { Scenario } from "../fakes/anthropic.ts";
import { withFakes } from "../fakes/msw.ts";
import { TransientError } from "./errors.ts";
import { buildSystemPrompt, buildUserPrompt, costUsd, type PullRequestContext, review } from "./review.ts";
import type { Rule } from "./rules.ts";

test("system prompt lists every rule with its id and severity", (t) => {
  const prompt = buildSystemPrompt([
    { id: "r1", title: "T", severity: "human", locked: false, body: "B", source: "standard" },
    { id: "r2", title: "U", severity: "warning", locked: true, body: "C", source: "repository" },
  ]);
  assert.match(prompt, /<rule id="r1" severity="human">\n# T\nB\n<\/rule>\n\n<rule id="r2"/);
  t.assert.snapshot(prompt);
});

test("user prompt marks renames and missing patches", () => {
  const prompt = buildUserPrompt({
    repository: "o/r",
    number: 1,
    title: "t",
    body: "",
    author: "a",
    authorType: "User",
    headRef: "feature",
    fork: false,
    labels: [],
    baseRef: "main",
    changedFiles: 1,
    sharedWith: [],
    files: [{ filename: "b.ts", previous_filename: "a.ts", additions: 0, deletions: 0 }],
  });
  assert.match(prompt, /# a\.ts -> b\.ts\n\(差分なし、またはバイナリ\)/);
});

test("user prompt wraps the PR and each file in tags", (t) => {
  t.assert.snapshot(
    buildUserPrompt({
      repository: "o/r",
      number: 7,
      title: "タイトル",
      body: "本文",
      author: "a",
      authorType: "User",
      headRef: "feature",
      fork: false,
      labels: [],
      baseRef: "main",
      changedFiles: 2,
      sharedWith: [],
      files: [
        { filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" },
        { filename: "b.ts", additions: 0, deletions: 1, patch: "@@ -1 +0,0 @@\n-y" },
      ],
    }),
  );
});

test("cost prices each kind of token", () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_creation_input_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
  } as never;
  assert.equal(costUsd(usage), 4 + 20 + 5 + 0.2);
});

test("cost treats missing cache counts as zero", () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 0,
    cache_creation_input_tokens: null,
    cache_read_input_tokens: null,
  } as never;
  assert.equal(costUsd(usage), 4);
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

const rules: Rule[] = [{ id: "r1", title: "T", severity: "human", locked: false, body: "B", source: "standard" }];
const context: PullRequestContext = {
  repository: "o/r",
  number: 1,
  title: "t",
  body: "",
  author: "a",
  authorType: "User",
  headRef: "feature",
  fork: false,
  labels: [],
  baseRef: "main",
  changedFiles: 1,
  sharedWith: [],
  files: [{ filename: "a.ts", additions: 1, deletions: 0, patch: "+x" }],
};
const client = () => new Anthropic({ apiKey: "test", maxRetries: 0 });
const unlimited = new AbortController().signal;

test("review sends the rules as a cached system prompt and asks for structured output", () =>
  withFakes(async ({ anthropic }) => {
    const result = await review(client(), rules, context, "medium", unlimited);
    assert.deepEqual(result.findings, []);
    assert.equal(result.costUsd, 0.18);
    const [request] = anthropic.requests;
    assert.ok(request);
    assert.equal(request.model, "claude-opus-5-5");
    assert.deepEqual(request.output_config?.effort, "medium");
    assert.equal(request.output_config?.format?.type, "json_schema");
    const two = [...rules, { ...rules[0], id: "r2" } as Rule];
    await review(client(), two, context, "medium", unlimited);
    const schema = anthropic.requests[1]?.output_config?.format?.schema as {
      properties: {
        findings: { items: { properties: { rule_id: unknown } } };
        rules: { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> };
      };
    };
    assert.deepEqual(schema.properties.findings.items.properties.rule_id, { enum: ["r1", "r2"] });
    assert.deepEqual(schema.properties.rules.required, ["r1", "r2"]);
    assert.equal(schema.properties.rules.additionalProperties, false);
    assert.deepEqual(schema.properties.rules.properties.r2, {
      type: "object",
      properties: { violated: { type: "boolean" } },
      required: ["violated"],
      additionalProperties: false,
    });
    assert.deepEqual(request.system, [
      { type: "text", text: buildSystemPrompt(rules), cache_control: { type: "ephemeral" } },
    ]);
    assert.deepEqual(request.messages, [{ role: "user", content: buildUserPrompt(context) }]);
  }));

test("review returns the findings the model reports", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.enqueue({
      kind: "review",
      review: {
        summary: "s",
        findings: [{ rule_id: "r1", path: "a.ts", line: 1, message: "m" }],
        needs_human_reason: null,
      },
    });
    const result = await review(client(), rules, context, "medium", unlimited);
    assert.deepEqual(result.findings, [{ rule_id: "r1", path: "a.ts", line: 1, message: "m" }]);
    assert.deepEqual(result.cleared, []);
  }));

const three = ["r1", "r2", "r3"].map((id): Rule => ({ ...(rules[0] as Rule), id }));

test("review reports which rules the model cleared", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.enqueue({
      kind: "review",
      review: {
        summary: "s",
        rules: { r1: { violated: false }, r2: { violated: true }, r3: { violated: false } },
        findings: [{ rule_id: "r2", path: "a.ts", line: 1, message: "m" }],
        needs_human_reason: null,
      },
    });
    const result = await review(client(), three, context, "medium", unlimited);
    assert.deepEqual(result.cleared, ["r1", "r3"]);
    assert.deepEqual(result.findings, [{ rule_id: "r2", path: "a.ts", line: 1, message: "m" }]);
    const clean = await review(client(), three, context, "medium", unlimited);
    assert.deepEqual(clean.cleared, ["r1", "r2", "r3"]);
  }));

test("a rule marked as violated without a location still counts, and a located finding wins over a cleared mark", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.enqueue({
      kind: "review",
      review: {
        summary: "s",
        rules: { r1: { violated: true }, r2: { violated: true }, r3: { violated: false } },
        findings: [
          { rule_id: "r2", path: "a.ts", line: 1, message: "m" },
          { rule_id: "r3", path: "b.ts", line: null, message: "n" },
        ],
        needs_human_reason: null,
      },
    });
    const result = await review(client(), three, context, "medium", unlimited);
    assert.deepEqual(result.findings, [
      { rule_id: "r2", path: "a.ts", line: 1, message: "m" },
      { rule_id: "r3", path: "b.ts", line: null, message: "n" },
      {
        rule_id: "r1",
        path: "",
        line: null,
        message: "Claude はこのルールに反していると判定したが、箇所を挙げなかった",
      },
    ]);
    assert.deepEqual(result.cleared, []);
  }));

for (const [name, scenario, reason] of [
  [
    "a refusal",
    { kind: "stop", stopReason: "refusal", text: "" },
    "モデルの応答が途中で終わった（stop_reason: refusal）",
  ],
  [
    "a response cut off by max_tokens",
    { kind: "stop", stopReason: "max_tokens", text: '{"summary": "' },
    "モデルの応答が途中で終わった（stop_reason: max_tokens）",
  ],
  [
    "a response that is not JSON",
    { kind: "stop", stopReason: "end_turn", text: "LGTM" },
    "モデルの応答が JSON として読めない",
  ],
  [
    "a response that is not the requested JSON",
    { kind: "review", review: { summary: 1 } as never },
    "モデルの応答が判定の形になっていない",
  ],
  [
    "a response that leaves a rule without a verdict",
    { kind: "review", review: { summary: "s", rules: {}, findings: [], needs_human_reason: null } },
    "モデルの応答が判定の形になっていない",
  ],
  [
    "a rule verdict that is not a boolean",
    {
      kind: "review",
      review: { summary: "s", rules: { r1: { violated: "no" } }, findings: [], needs_human_reason: null } as never,
    },
    "モデルの応答が判定の形になっていない",
  ],
  [
    "a finding for a rule the model was not given",
    {
      kind: "review",
      review: {
        summary: "s",
        findings: [{ rule_id: "r_1", path: "a.ts", line: 1, message: "m" }],
        needs_human_reason: null,
      },
    },
    "モデルの応答が判定の形になっていない",
  ],
] as const) {
  test(`${name} needs a human`, () =>
    withFakes(async ({ anthropic }) => {
      anthropic.enqueue(scenario as Scenario);
      const result = await review(client(), rules, context, "medium", unlimited);
      assert.deepEqual(result, {
        summary: "モデルが判定を返さなかった。",
        findings: [],
        needsHumanReason: reason,
        cleared: [],
        costUsd: 0.18,
      });
    }));
}

test("only text blocks are read as the verdict", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.enqueue({
      kind: "content",
      content: [
        { type: "thinking", thinking: "{", signature: "sig", text: "{" } as never,
        { type: "text", text: '{"summary":"ok","rules":{"r1":{"violated":false}},"findings":[],', citations: null },
        { type: "text", text: '"needs_human_reason":"why"}', citations: null },
      ],
    });
    const result = await review(client(), rules, context, "low", unlimited);
    assert.equal(result.summary, "ok");
    assert.equal(result.needsHumanReason, "why");
  }));

test("API errors are raised for the caller to handle", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.enqueue({
      kind: "error",
      status: 400,
      type: "invalid_request_error",
      message: "credit balance is too low",
    });
    await assert.rejects(review(client(), rules, context, "medium", unlimited), /credit balance is too low/);
  }));

test("API failures that may pass on a retry are raised as transient", () =>
  withFakes(async ({ anthropic }) => {
    for (const status of [408, 409, 429, 500, 529]) {
      anthropic.enqueue({ kind: "error", status, type: "overloaded_error", message: "busy" });
      await assert.rejects(
        review(client(), rules, context, "medium", unlimited),
        (error) => error instanceof TransientError && /busy/.test(error.message),
        String(status),
      );
    }
    anthropic.enqueue({ kind: "drop" });
    await assert.rejects(
      review(client(), rules, context, "medium", unlimited),
      (error) => error instanceof TransientError && /Connection error/.test(error.message),
    );
  }));

test("API failures that a retry cannot fix are raised as they are", () =>
  withFakes(async ({ anthropic }) => {
    for (const status of [400, 401, 403, 404, 413, 499]) {
      anthropic.enqueue({ kind: "error", status, type: "invalid_request_error", message: "no" });
      await assert.rejects(
        review(client(), rules, context, "medium", unlimited),
        (error) => error instanceof Anthropic.APIError && error.status === status,
        String(status),
      );
    }
    const broken = { messages: { create: () => Promise.reject(new TypeError("boom")) } } as never;
    await assert.rejects(
      review(broken, rules, context, "medium", unlimited),
      (error) => error instanceof TypeError && error.message === "boom",
    );
  }));

test("a review that outlives its deadline is stopped and is not retried", () =>
  withFakes(async ({ anthropic }) => {
    const late = (error: unknown) =>
      error instanceof Error && !(error instanceof TransientError) && /^時間切れ/.test(error.message);
    anthropic.enqueue({ kind: "stall", ms: 300 });
    await assert.rejects(review(client(), rules, context, "medium", AbortSignal.timeout(20)), late);
    await assert.rejects(review(client(), rules, context, "medium", AbortSignal.abort()), late);
    anthropic.enqueue({ kind: "stall", ms: 20 });
    assert.equal((await review(client(), rules, context, "medium", AbortSignal.timeout(5000))).summary, "問題なし");
  }));
