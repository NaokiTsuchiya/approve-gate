import assert from "node:assert/strict";
import { createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KMSClient } from "@aws-sdk/client-kms";
import { STSClient } from "@aws-sdk/client-sts";
import { ANTHROPIC_PROXY_URL, APPCONFIG_AGENT_URL, GHES_API_URL, withFakes } from "../fakes/msw.ts";
import { type AwsClients, awsClients, createHandler } from "./lambda.ts";

const pair = generateKeyPairSync("rsa", {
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
  GITHUB_APP_KMS_KEY_ID: "alias/gate",
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
  ANTHROPIC_ORGANIZATION_ID: "org-1",
};

function keyless() {
  const signedWith: unknown[] = [];
  const issued: unknown[] = [];
  const aws: AwsClients = {
    kms: {
      async send(command) {
        signedWith.push(command.input.KeyId);
        const signature = createSign("RSA-SHA256")
          .update(command.input.Message as Uint8Array)
          .sign(pair.privateKey);
        return { Signature: new Uint8Array(signature) };
      },
    },
    sts: {
      async send(command) {
        issued.push(command.input.Audience);
        return { WebIdentityToken: "aws.identity.token" };
      },
    },
  };
  const verified = (authorization: string | null) => {
    const [header, claims, signature] = String(authorization)
      .replace(/^bearer /i, "")
      .split(".");
    return createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(pair.publicKey, String(signature), "base64url");
  };
  return { aws, signedWith, issued, verified };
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

test("a push with the same diff carries the verdict over from the commit it replaced", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, keyless().aws, (entry) => logs.push(entry));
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

const redeliver = { task: "redeliver" } as const;
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

test("the scheduled task redelivers the webhook deliveries of the last three hours that never succeeded", () =>
  withFakes(async ({ github, anthropic }) => {
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, keyless().aws, (entry) => logs.push(entry));
    github.addHookDelivery({ guid: "too-old", status: "Failed", delivered_at: minutesAgo(181) });
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed", delivered_at: minutesAgo(179) });
    github.addHookDelivery({ guid: "fine", delivered_at: minutesAgo(5) });

    assert.deepEqual(await handler(redeliver, context), { seen: 3, redelivered: [lost.id], failed: [] });
    assert.deepEqual(logs, [{ event: "redelivered", seen: 3, redelivered: [lost.id], failed: [] }]);
    assert.deepEqual(
      github.hookDeliveries.filter((delivery) => delivery.redelivery).map((delivery) => delivery.guid),
      ["lost"],
    );
    assert.equal(anthropic.requests.length, 0);
    assert.deepEqual(await handler(redeliver, context), { seen: 4, redelivered: [], failed: [] });
  }));

test("the scheduled task uses the configured GitHub API URL", () =>
  withFakes(async ({ github, ghesPaths }) => {
    const handler = createHandler({ ...env, GITHUB_API_URL: GHES_API_URL }, keyless().aws, () => {});
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed" });
    assert.deepEqual((await handler(redeliver, context)).redelivered, [lost.id]);
    assert.deepEqual(ghesPaths, ["/app/hook/deliveries", `/app/hook/deliveries/${lost.id}/attempts`]);
  }));

test("an event that is neither SQS records nor a known task is an error", async () => {
  const handler = createHandler(env, keyless().aws, () => {}) as (event: unknown, context: unknown) => Promise<unknown>;
  await assert.rejects(handler({ task: "rebuild", detail: {} }, context), /unknown event: task, detail/);
  await assert.rejects(handler({}, context), /unknown event: $/);
});

test("the handler wires the KMS-signed App JWT, the installation token and the federated Claude token into the worker", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { aws, signedWith, issued, verified } = keyless();
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(
      { ...env, REVIEW_EFFORT: "high", ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_1", ANTHROPIC_WORKSPACE_ID: "wrkspc_1" },
      aws,
      (entry) => logs.push(entry),
    );

    assert.deepEqual(await handler({ Records: [delivery("m1"), delivery("m2")] }, context), { batchItemFailures: [] });
    addPullRequest(github, "head2");
    const relabelled = {
      messageId: "m3",
      body: JSON.stringify({
        action: "labeled",
        label: { name: "approve-gate/recheck" },
        installation: { id: 7 },
        repository: { name: "r", owner: { login: "o" } },
        pull_request: { number: 3, head: { sha: "head2" } },
      }),
    };
    assert.deepEqual(await handler({ Records: [relabelled] }, context), { batchItemFailures: [] });

    assert.deepEqual(signedWith, ["alias/gate"]);
    assert.deepEqual(
      github.issuedTokens.map((t) => t.installationId),
      [7],
    );
    const minted = github.requests.filter((request) => request.path === "/app/installations/7/access_tokens");
    assert.deepEqual(
      minted.map((request) => verified(request.authorization)),
      [true],
    );
    assert.deepEqual(
      github.checkRuns.map((run) => run.conclusion),
      ["success", "success"],
    );
    assert.equal(anthropic.requests[0]?.output_config?.effort, "high");
    assert.match(
      github.checkRuns[0]?.output?.summary ?? "",
      /effort `high`）\n- approve-gate のバージョン: `unknown`$/,
    );
    assert.deepEqual(
      logs.map((l) => l.verdict ?? l.reason),
      ["approve", "already-reviewed", "approve"],
    );
    assert.deepEqual(issued, [["https://api.anthropic.com"]]);
    assert.deepEqual(anthropic.exchanges[0]?.body, {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "aws.identity.token",
      federation_rule_id: "fdrl_1",
      organization_id: "org-1",
      service_account_id: "svac_1",
      workspace_id: "wrkspc_1",
    });
    assert.deepEqual(anthropic.authorizations, ["Bearer sk-ant-oat01-fake-1", "Bearer sk-ant-oat01-fake-1"]);
  }));

test("the scheduled task signs its App JWT with KMS too", () =>
  withFakes(async ({ github }) => {
    const { aws, signedWith, verified } = keyless();
    const handler = createHandler(env, aws, () => {});
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed" });
    assert.deepEqual((await handler(redeliver, context)).redelivered, [lost.id]);
    assert.deepEqual(signedWith, ["alias/gate"]);
    assert.deepEqual(
      github.requests.map((request) => verified(request.authorization)),
      [true, true],
    );
  }));

test("a refused token exchange hands the PR to a human with the reason", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    anthropic.exchangeStatus = 401;
    const handler = createHandler(env, keyless().aws, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.match(github.checkRuns[0]?.output?.summary ?? "", /Token exchange failed with status 401/);
    assert.equal(anthropic.requests.length, 0);
  }));

test("a failed KMS signature fails the record, and a failed STS call hands the PR to a human", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const { aws } = keyless();
    const refused = { send: () => Promise.reject(new Error("AccessDeniedException")) };

    const unsigned = createHandler(env, { ...aws, kms: refused }, () => {});
    assert.deepEqual(await unsigned({ Records: [delivery("m1")] }, context), {
      batchItemFailures: [{ itemIdentifier: "m1" }],
    });
    assert.equal(github.checkRuns.length, 0);

    const unidentified = createHandler(env, { ...aws, sts: refused }, () => {});
    assert.deepEqual(await unidentified({ Records: [delivery("m2")] }, context), { batchItemFailures: [] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.match(github.checkRuns[0]?.output?.summary ?? "", /AccessDeniedException/);
    assert.equal(anthropic.exchanges.length, 0);
  }));

test("the deployed function talks to STS and KMS with the SDK clients", () => {
  const aws = awsClients();
  assert.ok(aws.sts instanceof STSClient);
  assert.ok(aws.kms instanceof KMSClient);
});

test("the token exchange and the reviews go to the configured Anthropic API URL", () =>
  withFakes(async ({ github, anthropic, anthropicProxyPaths }) => {
    addPullRequest(github);
    const handler = createHandler({ ...env, ANTHROPIC_BASE_URL: ANTHROPIC_PROXY_URL }, keyless().aws, () => {});
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
    assert.deepEqual(anthropicProxyPaths, ["/v1/oauth/token", "/v1/messages"]);
    assert.equal(anthropic.requests.length, 1);
    assert.equal(github.checkRuns[0]?.conclusion, "success");
  }));

test("the KMS key and the federation rule are required", () => {
  for (const name of ["GITHUB_APP_KMS_KEY_ID", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID"]) {
    assert.throws(() => createHandler({ ...env, [name]: undefined }, keyless().aws), new RegExp(name));
    assert.throws(() => createHandler({ ...env, [name]: "" }, keyless().aws), new RegExp(name));
  }
  assert.throws(
    () => createHandler({ ...env, ANTHROPIC_SERVICE_ACCOUNT_ID: "" }, keyless().aws),
    /ANTHROPIC_SERVICE_ACCOUNT_ID/,
  );
  assert.throws(() => createHandler({ ...env, ANTHROPIC_WORKSPACE_ID: "" }, keyless().aws), /ANTHROPIC_WORKSPACE_ID/);
  for (const url of ["nope", "http://anthropic.test", "shttps://anthropic.test", "https2://anthropic.test"]) {
    assert.throws(() => createHandler({ ...env, ANTHROPIC_BASE_URL: url }, keyless().aws), /ANTHROPIC_BASE_URL/);
  }
});

test("an invalid environment fails at start-up", () => {
  assert.throws(() => createHandler({}, keyless().aws), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, GITHUB_APP_ID: "abc" }, keyless().aws), /GITHUB_APP_ID/);
  assert.throws(() => createHandler({ ...env, REVIEW_EFFORT: "max" }, keyless().aws), /REVIEW_EFFORT/);
  assert.throws(() => createHandler({ ...env, GITHUB_API_URL: "not a url" }, keyless().aws), /GITHUB_API_URL/);
});

test("only the owners on the allowlist are judged, whatever the case of their names", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const run = async (owners: string) => {
      const logs: Record<string, unknown>[] = [];
      const handler = createHandler({ ...env, ALLOWED_OWNERS: owners }, keyless().aws, (entry) => logs.push(entry));
      assert.deepEqual(await handler({ Records: [delivery("m1")] }, context), { batchItemFailures: [] });
      return logs.map((l) => l.event);
    };
    assert.deepEqual(await run("someone, else"), ["ignored"]);
    assert.deepEqual(github.issuedTokens, []);
    assert.deepEqual(await run(" someone , O "), ["verdict"]);

    for (const owners of ["", "o,,p", "o, "]) {
      assert.throws(
        () => createHandler({ ...env, ALLOWED_OWNERS: owners }, keyless().aws),
        /ALLOWED_OWNERS,\d owner を/,
      );
    }
  }));

test("logs go to stdout as JSON by default", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  return createHandler(env, keyless().aws)({ Records: [{ messageId: "m", body: "{" }] }, context).then((result) => {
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
    writeFileSync(join(root, "version"), "v2026.12.10.5\n");
    const handler = createHandler({ ...env, GITHUB_API_URL: GHES_API_URL, RULES_DIR: dir }, keyless().aws, () => {});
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
  const dir = mkdtempSync(join(tmpdir(), "rules-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const invalid = { message: `invalid rules: ${join(dir, "standard")} is missing or has no locked rule` };
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, keyless().aws), invalid);
  mkdirSync(join(dir, "standard"));
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, keyless().aws), invalid);
  writeFileSync(join(dir, "standard", "soft.md"), "---\nid: soft\nseverity: human\n---\n外せるルール\n");
  assert.throws(() => createHandler({ ...env, RULES_DIR: dir }, keyless().aws), invalid);
  writeFileSync(
    join(dir, "standard", "hard.md"),
    "---\nid: hard\nseverity: human\nlocked: true\n---\n外せないルール\n",
  );
  assert.doesNotThrow(() => createHandler({ ...env, RULES_DIR: dir }, keyless().aws));
});

test("every effort level is accepted, and environment errors are listed together", () => {
  for (const effort of ["low", "medium", "high"]) createHandler({ ...env, REVIEW_EFFORT: effort }, keyless().aws);
  assert.throws(
    () => createHandler({ ...env, GITHUB_APP_ID: "0", REVIEW_EFFORT: "max" }, keyless().aws),
    (error: Error) => /^invalid environment: GITHUB_APP_ID .+; REVIEW_EFFORT .+$/.test(error.message),
  );
  assert.throws(() => createHandler({ ...env, RULES_DIR: "" }, keyless().aws), /RULES_DIR/);
});

test("the kill switch is read from AppConfig on every job when configured", () =>
  withFakes(async ({ github, anthropic, appConfig }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler({ ...env, ...appConfigEnv }, keyless().aws, (entry) => logs.push(entry));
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
  }));

test("an unreadable flag configuration hands the PR to a human", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    await createHandler({ ...env, ...appConfigEnv }, keyless().aws, (entry) => logs.push(entry))(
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
    const logs: Record<string, unknown>[] = [];
    await createHandler(env, keyless().aws, (entry) => logs.push(entry))({ Records: [delivery("m1")] }, context);
    assert.equal(logs[0]?.switch, "on");
    assert.deepEqual(appConfig.requests, []);
    for (const missing of ["APPCONFIG_APPLICATION", "APPCONFIG_ENVIRONMENT", "APPCONFIG_PROFILE"]) {
      const partial: Record<string, string> = { ...env, ...appConfigEnv };
      delete partial[missing];
      assert.throws(() => createHandler(partial, keyless().aws), /3 つともそろえるか、どれも書かない/, missing);
    }
    assert.throws(() => createHandler({ ...env, APPCONFIG_APPLICATION: "" }, keyless().aws), /APPCONFIG_APPLICATION/);
    assert.throws(
      () => createHandler({ ...env, ...appConfigEnv, APPCONFIG_AGENT_URL: "nope" }, keyless().aws),
      /APPCONFIG_AGENT_URL/,
    );
  }));

test("the agent URL defaults to the extension's local port", () =>
  withFakes(async ({ github, appConfig }) => {
    addPullRequest(github);
    appConfig.set("a", "e", "p", { observe_all: { enabled: true } });
    const logs: Record<string, unknown>[] = [];
    const local = { ...env, APPCONFIG_APPLICATION: "a", APPCONFIG_ENVIRONMENT: "e", APPCONFIG_PROFILE: "p" };
    await createHandler(local, keyless().aws, (entry) => logs.push(entry))({ Records: [delivery("m1")] }, context);
    assert.equal(appConfig.local, true);
    assert.equal(logs.find((l) => l.event === "verdict")?.switch, "observe");
  }));

test("the review is stopped when the invocation has no time left beyond what closing the check run needs", () =>
  withFakes(async ({ github, anthropic }) => {
    addPullRequest(github);
    const handler = createHandler(env, keyless().aws, () => {});
    anthropic.enqueue({ kind: "stall", ms: 300 });
    const nearlyOver = { getRemainingTimeInMillis: () => 30_000 };
    assert.deepEqual(await handler({ Records: [delivery("m1")] }, nearlyOver), { batchItemFailures: [] });
    assert.equal(github.checkRuns[0]?.conclusion, "action_required");
    assert.match(github.checkRuns[0]?.output?.summary ?? "", /gate がエラーで止まった: 時間切れ/);
  }));

test("a transient GitHub failure is retried by SQS and the next delivery closes the same check run", () =>
  withFakes(async ({ github }) => {
    addPullRequest(github);
    const logs: Record<string, unknown>[] = [];
    const handler = createHandler(env, keyless().aws, (entry) => logs.push(entry));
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
