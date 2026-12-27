import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { GetParameterCommand } from "@aws-sdk/client-ssm";
import { APPCONFIG_AGENT_URL, GHES_API_URL, withFakes } from "../fakes/msw.ts";
import { createHandler, type ParameterStore } from "./lambda.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const appConfigEnv = {
  APPCONFIG_AGENT_URL: APPCONFIG_AGENT_URL,
  APPCONFIG_APPLICATION: "approve-gate",
  APPCONFIG_ENVIRONMENT: "prod",
  APPCONFIG_PROFILE: "flags",
};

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

const context = { getRemainingTimeInMillis: () => 300_000 };

const delivery = (messageId: string) => ({
  messageId,
  body: JSON.stringify({
    action: "opened",
    installation: { id: 7 },
    repository: { name: "r", owner: { login: "o" } },
    pull_request: { number: 3, head: { sha: "head" } },
  }),
});

function addPullRequest(github: import("../fakes/github.ts").FakeGitHub, headSha = "head") {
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
      head: { sha: headSha, ref: "feature", repo: { full_name: "o/r" } },
      base: { sha: "ba5e".repeat(10), ref: "main", repo: { full_name: "o/r" } },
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

    assert.deepEqual(await handler({ Records: [delivery("m1"), delivery("m2")] }, context), { batchItemFailures: [] });

    assert.deepEqual(asked, ["/gate/key", "/gate/anthropic"]);
    assert.deepEqual(
      github.issuedTokens.map((t) => t.installationId),
      [7, 7],
    );
    assert.equal(github.checkRuns[0]?.conclusion, "success");
    assert.equal(anthropic.requests[0]?.output_config?.effort, "high");
    assert.match(
      github.checkRuns[0]?.output?.summary ?? "",
      /effort `high`）\n- approve-gate のバージョン: `unknown`$/,
    );
    assert.deepEqual(
      logs.map((l) => l.verdict ?? l.reason),
      ["approve", "already-reviewed"],
    );
  }));

test("a push with the same diff carries the verdict over from the commit it replaced", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    await handler({ Records: [delivery("m1")] }, context);

    addPullRequest(github, "head2");
    const push = {
      messageId: "m2",
      body: JSON.stringify({
        action: "synchronize",
        before: "head",
        installation: { id: 7 },
        repository: { name: "r", owner: { login: "o" } },
        pull_request: { number: 3, head: { sha: "head2" } },
      }),
    };
    assert.deepEqual(await handler({ Records: [push] }, context), { batchItemFailures: [] });

    assert.equal(anthropic.requests.length, 1);
    const [first, second] = github.checkRuns;
    assert.deepEqual([second?.head_sha, second?.conclusion], ["head2", "success"]);
    assert.equal(second?.external_id, first?.external_id);
    assert.match(second?.output.summary ?? "", /^差分・タイトル・本文・ルールが head のときと同じなので/);
    assert.deepEqual(
      logs.map((l) => [l.verdict, l.inheritedFrom, l.costUsd]),
      [
        ["approve", null, 0.18],
        ["approve", "head", 0],
      ],
    );
    assert.equal(github.reviews("o", "r", 3).at(-1)?.commit_id, "head2");
  }));

test("a failed SSM read fails the record and is retried on the next delivery", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" }, 1);
    const handler = createHandler(env, ssm, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), {
      batchItemFailures: [{ itemIdentifier: "m1" }],
    });
    assert.deepEqual(await handler({ Records: [delivery("m2")] }, context), { batchItemFailures: [] });
    assert.deepEqual(asked, ["/gate/key", "/gate/key", "/gate/anthropic"]);
  }));

function rotating(values: Record<string, string[]>) {
  const asked: string[] = [];
  const ssm: ParameterStore = {
    async send(command: GetParameterCommand) {
      const name = String(command.input.Name);
      asked.push(name);
      const queue = values[name] ?? [];
      return { Parameter: { Value: queue.length > 1 ? queue.shift() : queue[0] } };
    },
  };
  return { ssm, asked };
}

test("a rotated Anthropic API key is read again when Claude answers 401", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm, asked } = rotating({ "/gate/key": [privateKey], "/gate/anthropic": ["sk-old", "sk-new"] });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    anthropic.enqueue({ kind: "error", status: 401, type: "authentication_error", message: "invalid x-api-key" });

    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.deepEqual(anthropic.apiKeys, ["sk-old", "sk-new"]);
    assert.equal(github.checkRuns[0]?.conclusion, "success");
    assert.deepEqual(logs[0], { event: "secret-reloaded", parameter: "/gate/anthropic" });
    assert.deepEqual(asked, ["/gate/key", "/gate/anthropic", "/gate/anthropic"]);
  }));

test("a 401 from Claude with an unchanged API key hands the PR to a human", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const handler = createHandler(env, ssm, () => {});
    anthropic.enqueue({ kind: "error", status: 401, type: "authentication_error", message: "invalid x-api-key" });

    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.deepEqual(anthropic.apiKeys, ["sk-test"]);
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.match(github.checkRuns[0]?.output?.summary ?? "", /invalid x-api-key/);
  }));

test("a rotated App private key is read again when GitHub refuses the token request", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const rotated = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const { ssm, asked } = rotating({ "/gate/key": [privateKey, rotated.privateKey], "/gate/anthropic": ["sk-test"] });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    github.failNext(/^POST \/app\/installations\/7\/access_tokens$/, 401);

    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.deepEqual(logs[0], { event: "secret-reloaded", parameter: "/gate/key" });
    assert.deepEqual(asked, ["/gate/key", "/gate/key", "/gate/anthropic"]);
    assert.equal(github.checkRuns[0]?.conclusion, "success");
    const signedBy = github.requests
      .filter((request) => request.path === "/app/installations/7/access_tokens")
      .map((request) => {
        const [header, payload, signature] = String(request.authorization)
          .replace(/^bearer /i, "")
          .split(".");
        const verifier = createVerify("RSA-SHA256").update(`${header}.${payload}`);
        return verifier.verify(rotated.publicKey, String(signature), "base64url") ? "rotated" : "first";
      });
    assert.deepEqual(signedBy, ["first", "rotated"]);
  }));

const redeliver = { task: "redeliver" } as const;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

test("the scheduled task redelivers the webhook deliveries of the last three hours that never succeeded", () =>
  withFakes(async ({ github, anthropic }) => {
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    github.addHookDelivery({ guid: "too-old", status: "Failed", delivered_at: minutesAgo(181) });
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed", delivered_at: minutesAgo(179) });
    github.addHookDelivery({ guid: "fine", delivered_at: minutesAgo(5) });

    assert.deepEqual(await handler(redeliver, context), { seen: 3, redelivered: [lost.id], failed: [] });
    assert.deepEqual(logs, [{ event: "redelivered", seen: 3, redelivered: [lost.id], failed: [] }]);
    assert.deepEqual(
      github.hookDeliveries.filter((delivery) => delivery.redelivery).map((delivery) => delivery.guid),
      ["lost"],
    );
    assert.deepEqual(asked, ["/gate/key"]);
    assert.equal(anthropic.requests.length, 0);
    assert.deepEqual(await handler(redeliver, context), { seen: 4, redelivered: [], failed: [] });
  }));

test("the scheduled task uses the configured GitHub API URL", () =>
  withFakes(async ({ github, ghesPaths }) => {
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const handler = createHandler({ ...env, GITHUB_API_URL: GHES_API_URL }, ssm, () => {});
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed" });
    assert.deepEqual((await handler(redeliver, context)).redelivered, [lost.id]);
    assert.deepEqual(ghesPaths, ["/app/hook/deliveries", `/app/hook/deliveries/${lost.id}/attempts`]);
  }));

test("the scheduled task reads a rotated App private key again when GitHub refuses it", () =>
  withFakes(async ({ github }) => {
    const { ssm, asked } = rotating({ "/gate/key": [privateKey, privateKey.replace("PRIVATE KEY", "PRIVATE  KEY")] });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    github.failNext(/^GET \/app\/hook\/deliveries$/, 401);
    assert.deepEqual(await handler(redeliver, context), { seen: 0, redelivered: [], failed: [] });
    assert.deepEqual(asked, ["/gate/key", "/gate/key"]);
    assert.deepEqual(logs[0], { event: "secret-reloaded", parameter: "/gate/key" });
  }));

test("an event that is neither SQS records nor a known task is an error", async () => {
  const { ssm } = store({});
  const handler = createHandler(env, ssm, () => {}) as (event: unknown, context: unknown) => Promise<unknown>;
  await assert.rejects(handler({ task: "rebuild", detail: {} }, context), /unknown event: task, detail/);
  await assert.rejects(handler({}, context), /unknown event: $/);
});

test("an empty SSM parameter is an error, not an empty secret", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": "" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), {
      batchItemFailures: [{ itemIdentifier: "m1" }],
    });
    assert.match(String(logs[0]?.error), /SSM parameter \/gate\/key is empty/);
  }));

test("an invalid environment fails at start-up", () => {
  const { ssm } = store({});
  assert.throws(() => createHandler({}, ssm), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, GITHUB_APP_ID: "abc" }, ssm), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, REVIEW_EFFORT: "max" }, ssm), /REVIEW_EFFORT/);
  assert.throws(() => createHandler({ ...env, GITHUB_API_URL: "not a url" }, ssm), /GITHUB_API_URL/);
});

test("only the owners on the allowlist are judged, whatever the case of their names", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const run = async (owners: string) => {
      const logs: Record<string, unknown>[] = [];
      const handler = createHandler({ ...env, ALLOWED_OWNERS: owners }, ssm, (entry) => logs.push(entry));
      assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
      return logs.map((l) => l.event);
    };
    assert.deepEqual(await run("someone, else"), ["ignored"]);
    assert.deepEqual(github.issuedTokens, []);
    assert.deepEqual(await run(" someone , O "), ["verdict"]);

    for (const owners of ["", "o,,p", "o, "]) {
      assert.throws(() => createHandler({ ...env, ALLOWED_OWNERS: owners }, ssm), /ALLOWED_OWNERS,\d owner を/);
    }
  }));

test("logs go to stdout as JSON by default", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  const { ssm } = store({});
  return createHandler(env, ssm)({ Records: [{ messageId: "m", body: "{" }] }, context).then((result) => {
    assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: "m" }] });
    assert.equal((JSON.parse(String(lines[0])) as { messageId: string }).messageId, "m");
  });
});

test("the GitHub API URL, the rules directory and the default effort come from the environment, and the version from the file next to the rules", (t) =>
  withFakes(async ({ github, anthropic, ghesPaths }) => {
    const root = mkdtempSync(join(tmpdir(), "function-"));
    t.after(() => rmSync(root, { recursive: true }));
    const dir = join(root, "rules");
    mkdirSync(join(dir, "standard"), { recursive: true });
    writeFileSync(
      join(dir, "standard", "only.md"),
      "---\nid: only\nseverity: human\nlocked: true\n---\n唯一のルール\n",
    );
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    writeFileSync(join(root, "version"), "v2026.12.10.5\n");
    const handler = createHandler({ ...env, GITHUB_API_URL: GHES_API_URL, RULES_DIR: dir }, ssm, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.match(
      github.checkRuns[0]?.output?.summary ?? "",
      /effort `medium`）\n- approve-gate のバージョン: `v2026\.12\.10\.5`$/,
    );
    assert.equal(ghesPaths.length, github.requests.length);
    assert.equal(ghesPaths[0], "/app/installations/7/access_tokens");
    const [request] = anthropic.requests;
    assert.equal(request?.output_config?.effort, "medium");
    assert.match(JSON.stringify(request?.system), /<rule id=\\"only\\" severity=\\"human\\">/);
    assert.doesNotMatch(JSON.stringify(request?.system), /no-secrets/);
  }));

test("standard rules that are missing, empty or without a locked rule fail at start-up", (t) => {
  const { ssm } = store({});
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const invalid = { message: `invalid rules: ${join(dir, "standard")} is missing or has no locked rule` };
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, ssm), invalid);
  mkdirSync(join(dir, "standard"));
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, ssm), invalid);
  writeFileSync(join(dir, "standard", "soft.md"), "---\nid: soft\nseverity: human\n---\n外せるルール\n");
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, ssm), invalid);
  writeFileSync(
    join(dir, "standard", "hard.md"),
    "---\nid: hard\nseverity: human\nlocked: true\n---\n外せないルール\n",
  );
  assert.doesNotThrow(() => createHandler({ ...env, RULES_DIR: dir }, ssm));
});

test("a missing SSM parameter is an error", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    const ssm: ParameterStore = { send: async () => ({}) };
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), {
      batchItemFailures: [{ itemIdentifier: "m1" }],
    });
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

test("the kill switch is read from AppConfig on every job when configured", () =>
  withFakes(async ({ github, anthropic, appConfig }) => {
    addPullRequest(github);
    const { ssm, asked } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler({ ...env, ...appConfigEnv }, ssm, (entry) => logs.push(entry));
    appConfig.set("approve-gate", "prod", "flags", { stop_gate: { enabled: true } });
    await handler({ Records: [delivery("m1")] }, context);
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.equal(anthropic.requests.length, 0);
    appConfig.set("approve-gate", "prod", "flags", { stop_gate: { enabled: false } });
    github.checkRuns.length = 0;
    await handler({ Records: [delivery("m2")] }, context);
    assert.equal(github.checkRuns[0]?.conclusion, "success");
    assert.deepEqual(
      logs.filter((l) => l.event === "verdict").map((l) => l.switch),
      ["off", "on"],
    );
    assert.equal(appConfig.requests.length, 3);
    assert.ok(!asked.some((name) => name.includes("switch")));
  }));

test("an unreadable flag configuration hands the PR to a human", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    await createHandler({ ...env, ...appConfigEnv }, ssm, (entry) => logs.push(entry))(
      { Records: [delivery("m1")] },
      context,
    );
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.equal(anthropic.requests.length, 0);
    assert.match(String(logs[0]?.error), /feature flag stop_gate を読めない: AppConfig を読めない: 404/);
  }));

test("without AppConfig the gate is on, and the AppConfig names go together", () =>
  withFakes(async ({ github, appConfig }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    await createHandler(env, ssm, (entry) => logs.push(entry))({ Records: [delivery("m1")] }, context);
    assert.equal(logs[0]?.switch, "on");
    assert.deepEqual(appConfig.requests, []);
    for (const missing of ["APPCONFIG_APPLICATION", "APPCONFIG_ENVIRONMENT", "APPCONFIG_PROFILE"]) {
      const partial: Record<string, string> = { ...env, ...appConfigEnv };
      delete partial[missing];
      assert.throws(() => createHandler(partial, ssm), /3 つともそろえるか、どれも書かない/, missing);
    }
    assert.throws(() => createHandler({ ...env, APPCONFIG_APPLICATION: "" }, ssm), /APPCONFIG_APPLICATION/);
    assert.throws(
      () => createHandler({ ...env, ...appConfigEnv, APPCONFIG_AGENT_URL: "nope" }, ssm),
      /APPCONFIG_AGENT_URL/,
    );
  }));

test("the agent URL defaults to the extension's local port", () =>
  withFakes(async ({ github, appConfig }) => {
    addPullRequest(github);
    appConfig.set("a", "e", "p", { observe_all: { enabled: true } });
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const local = { ...env, APPCONFIG_APPLICATION: "a", APPCONFIG_ENVIRONMENT: "e", APPCONFIG_PROFILE: "p" };
    await createHandler(local, ssm, (entry) => logs.push(entry))({ Records: [delivery("m1")] }, context);
    assert.equal(appConfig.local, true);
    assert.equal(logs.find((l) => l.event === "verdict")?.switch, "observe");
  }));

test("the review is stopped when the invocation has no time left beyond what closing the check run needs", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const handler = createHandler(env, ssm, () => {});
    anthropic.enqueue({ kind: "stall", ms: 300 });
    const nearlyOver = { getRemainingTimeInMillis: () => 30_000 };
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, nearlyOver), { batchItemFailures: [] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.match(github.checkRuns[0]?.output?.summary ?? "", /gate がエラーで止まった: 時間切れ/);
  }));

test("a transient GitHub failure is retried by SQS and the next delivery closes the same check run", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const { ssm } = store({ "/gate/key": privateKey, "/gate/anthropic": "sk-test" });
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, ssm, (entry) => logs.push(entry));
    const received = (count: number) => ({
      Records: [{ ...delivery("m1"), attributes: { ApproximateReceiveCount: String(count) } }],
    });

    github.failNext(/^GET \/repos\/o\/r\/pulls\/3\/files$/, 502);
    assert.deepEqual(await handler(received(1), context), { batchItemFailures: [{ itemIdentifier: "m1" }] });
    assert.deepEqual(
      github.checkRuns.map((run) => run.status),
      ["in_progress"],
    );
    assert.equal(logs[0]?.event, "retry");

    assert.deepEqual(await handler(received(2), context), { batchItemFailures: [] });
    assert.deepEqual(
      github.checkRuns.map((run) => [run.status, run.conclusion]),
      [["completed", "success"]],
    );
  }));
