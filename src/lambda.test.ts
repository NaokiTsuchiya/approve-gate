import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { GetParameterCommand } from "@aws-sdk/client-ssm";
import { GHES_API_URL, withFakes } from "../fakes/msw.ts";
import { createHandler, type ParameterStore } from "./lambda.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const env = {
  GITHUB_APP_ID: "42",
  GITHUB_APP_PRIVATE_KEY_PARAMETER: "/gate/key",
  ANTHROPIC_API_KEY_PARAMETER: "/gate/anthropic",
};

function store(values: Record<string, string | undefined>, failures = 0) {
  const asked: string[] = [];
  let failing = failures;
  const ssm: ParameterStore = {
    async send(command: GetParameterCommand) {
      const name = String(command.input.Name);
      asked.push(name);
      assert.equal(command.input.WithDecryption, true);
      if (failing-- > 0) throw new Error("ssm down");
      return { Parameter: { Value: values[name] } };
    },
  };
  return { ssm, asked };
}

const delivery = (messageId: string) => ({
  messageId,
  body: JSON.stringify({
    action: "opened",
    installation: { id: 7 },
    repository: { name: "r", owner: { login: "o" } },
    pull_request: { number: 3, head: { sha: "head" } },
  }),
});

function addPullRequest(github: import("../fakes/github.ts").FakeGitHub) {
  github.addPullRequest(
    "o",
    "r",
    {
      number: 3,
      title: "t",
      body: null,
      draft: false,
      state: "open",
      user: { login: "a", type: "User" },
      head: { sha: "head", ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: "base", ref: "main", repo: { full_name: "o/r" } },
      labels: [],
      changed_files: 1,
    },
    [{ filename: "README.md", status: "modified", additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+x" }],
  );
}

test("the handler wires SSM secrets, the GitHub App token and Claude into the worker", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler({ ...env, REVIEW_EFFORT: "high" }, ssm, (entry) => logs.push(entry));

    assert.deepEqual(await handler({ Records: [delivery("m1"), delivery("m2")] }), { batchItemFailures: [] });

    assert.deepEqual(asked, ["/gate/key", "/gate/anthropic"]);
    assert.deepEqual(
      github.issuedTokens.map((t) => t.installationId),
      [7, 7],
    );
    assert.equal(github.checkRuns[0]?.conclusion, "success");
    assert.equal(anthropic.requests[0]?.output_config?.effort, "high");
    assert.deepEqual(
      logs.map((l) => l.verdict ?? l.reason),
      ["approve", "already-reviewed"],
    );
  }));

test("a failed SSM read fails the record and is retried on the next delivery", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" }, 1);
    const handler = createHandler(env, ssm, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }), { batchItemFailures: [{ itemIdentifier: "m1" }] });
    assert.deepEqual(await handler({ Records: [delivery("m2")] }), { batchItemFailures: [] });
    assert.deepEqual(asked, ["/gate/key", "/gate/key", "/gate/anthropic"]);
  }));

test("an empty SSM parameter is an error, not an empty secret", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": "" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    assert.deepEqual(await handler({ Records: [delivery("m1")] }), { batchItemFailures: [{ itemIdentifier: "m1" }] });
    assert.match(String(logs[0]?.error), /SSM parameter \/gate\/key is empty/);
  }));

test("an invalid environment fails at start-up", () => {
  const { ssm } = store({});
  assert.throws(() => createHandler({}, ssm), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, GITHUB_APP_ID: "abc" }, ssm), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, REVIEW_EFFORT: "max" }, ssm), /REVIEW_EFFORT/);
  assert.throws(() => createHandler({ ...env, GITHUB_API_URL: "not a url" }, ssm), /GITHUB_API_URL/);
});

test("logs go to stdout as JSON by default", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const { ssm } = store({});
  return createHandler(
    env,
    ssm,
  )({ Records: [{ messageId: "m", body: "{" }] }).then((result) => {
    assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: "m" }] });
    assert.equal((JSON.parse(String(lines[0])) as { messageId: string }).messageId, "m");
  });
});

test("the GitHub API URL, the rules directory and the default effort come from the environment", (t) =>
  withFakes(async ({ github, anthropic, ghesPaths }) => {
    const dir = mkdtempSync(join(tmpdir(), "rules-"));
    t.after(() => rmSync(dir, { recursive: true }));
    mkdirSync(join(dir, "standard"));
    writeFileSync(join(dir, "standard", "only.md"), "---\nid: only\nseverity: human\n---\n唯一のルール\n");
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const handler = createHandler({ ...env, GITHUB_API_URL: GHES_API_URL, RULES_DIR: dir }, ssm, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }), { batchItemFailures: [] });
    assert.equal(ghesPaths.length, github.requests.length);
    assert.equal(ghesPaths[0], "/app/installations/7/access_tokens");
    const [request] = anthropic.requests;
    assert.equal(request?.output_config?.effort, "medium");
    assert.match(JSON.stringify(request?.system), /<rule id=\\"only\\" severity=\\"human\\">/);
    assert.doesNotMatch(JSON.stringify(request?.system), /no-secrets/);
  }));

test("a missing SSM parameter is an error", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    const ssm: ParameterStore = { send: async () => ({}) };
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    assert.deepEqual(await handler({ Records: [delivery("m1")] }), { batchItemFailures: [{ itemIdentifier: "m1" }] });
    assert.match(String(logs[0]?.error), /SSM parameter \/gate\/key is empty/);
  }));

test("every effort level is accepted, and environment errors are listed together", () => {
  const { ssm } = store({});
  for (const effort of ["low", "medium", "high"]) createHandler({ ...env, REVIEW_EFFORT: effort }, ssm);
  assert.throws(
    () => createHandler({ ...env, GITHUB_APP_ID: "0", REVIEW_EFFORT: "max" }, ssm),
    (error: Error) => /^invalid environment: GITHUB_APP_ID .+; REVIEW_EFFORT .+$/.test(error.message),
  );
  assert.throws(() => createHandler({ ...env, RULES_DIR: "" }, ssm), /RULES_DIR/);
});

test("the kill switch is read from SSM on every job when configured", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const values: Record<string, string> = {
      "/gate/key": privateKey,
      "/gate/anthropic": "sk-test",
      "/gate/switch": "off\n",
    };
    const { ssm, asked } = store(values);
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler({ ...env, GATE_SWITCH_PARAMETER: "/gate/switch" }, ssm, (entry) => logs.push(entry));
    await handler({ Records: [delivery("m1")] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.equal(anthropic.requests.length, 0);
    values["/gate/switch"] = "observe";
    await handler({ Records: [{ ...delivery("m2"), body: delivery("m2").body.replace('"opened"', '"labeled"') }] });
    values["/gate/switch"] = "on";
    github.checkRuns.length = 0;
    await handler({ Records: [delivery("m3")] });
    assert.deepEqual(
      logs.filter((l) => l.event === "verdict").map((l) => l.switch),
      ["off", "on"],
    );
    assert.equal(asked.filter((name) => name === "/gate/switch").length, 2);
  }));

test("an unknown switch value hands the PR to a human", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test", "/gate/switch": "maybe" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler({ ...env, GATE_SWITCH_PARAMETER: "/gate/switch" }, ssm, (entry) => logs.push(entry));
    await handler({ Records: [delivery("m1")] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.equal(anthropic.requests.length, 0);
    assert.equal(logs[0]?.error, "/gate/switch は on / observe / off のどれかにする（maybe）");
  }));

test("without a switch parameter the gate is on and the switch is never read", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    await createHandler(env, ssm, (entry) => logs.push(entry))({ Records: [delivery("m1")] });
    assert.equal(logs[0]?.switch, "on");
    assert.deepEqual(asked, ["/gate/key", "/gate/anthropic"]);
    assert.throws(() => createHandler({ ...env, GATE_SWITCH_PARAMETER: "" }, ssm), /GATE_SWITCH_PARAMETER/);
  }));
