import assert from "node:assert/strict";
import { createPublicKey, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { CreateKeyCommand, GetPublicKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  DeleteFunctionCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { CreateQueueCommand, GetQueueAttributesCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Scenario } from "../fakes/anthropic.ts";
import type { FakeFile, FakePullRequest } from "../fakes/github.ts";

const AWS_ENDPOINT = process.env.E2E_AWS_ENDPOINT ?? "http://localhost:4566";
const WIREMOCK = process.env.E2E_GITHUB_URL ?? "http://localhost:8081";
const ANTHROPIC = process.env.E2E_ANTHROPIC_URL ?? "http://localhost:8080";
const FUNCTION = "approve-gate";
const APP_ID = 42;
const OWNER = "naoki";
const REPO = "sandbox";
const INSTALLATION_ID = 7;
const FEDERATION_RULE_ID = "fdrl_e2e";
const REPO_PATH = `/repos/${OWNER}/${REPO}`;

const aws = {
  endpoint: AWS_ENDPOINT,
  region: "us-east-1",
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
};
const lambda = new LambdaClient(aws);
const sqs = new SQSClient(aws);
const kms = new KMSClient(aws);
let queueUrl = "";
let keyId = "";

async function call(base: string, path: string, body?: unknown): Promise<Response> {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
  });
  assert.ok(response.ok, `${base}${path}: ${response.status}`);
  return response;
}

interface LoggedRequest {
  method: string;
  url: string;
  body: string;
  headers: Record<string, string>;
}

async function githubRequests(method: string, urlPath: string): Promise<LoggedRequest[]> {
  const response = await call(WIREMOCK, "/__admin/requests/find", { method, urlPath });
  return ((await response.json()) as { requests: LoggedRequest[] }).requests;
}

async function deploy(): Promise<void> {
  keyId =
    (await kms.send(new CreateKeyCommand({ KeySpec: "RSA_2048", KeyUsage: "SIGN_VERIFY" }))).KeyMetadata?.KeyId ?? "";

  queueUrl =
    (await sqs.send(new CreateQueueCommand({ QueueName: "approve-gate", Attributes: { VisibilityTimeout: "360" } })))
      .QueueUrl ?? "";
  const queueArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["QueueArn"] })))
    .Attributes?.QueueArn;

  await lambda.send(new DeleteFunctionCommand({ FunctionName: FUNCTION })).catch(() => undefined);
  await lambda.send(
    new CreateFunctionCommand({
      FunctionName: FUNCTION,
      Runtime: "nodejs26.x",
      Handler: "handler.handler",
      Role: "arn:aws:iam::000000000000:role/approve-gate",
      Code: { ZipFile: readFileSync("dist/function.zip") },
      Timeout: 60,
      Environment: {
        Variables: {
          GITHUB_APP_ID: String(APP_ID),
          GITHUB_APP_KMS_KEY_ID: keyId,
          ANTHROPIC_FEDERATION_RULE_ID: FEDERATION_RULE_ID,
          ANTHROPIC_ORGANIZATION_ID: "org-e2e",
          GITHUB_API_URL: "http://github:8080",
          ANTHROPIC_BASE_URL: "https://github:8443",
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
        },
      },
    }),
  );
  await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: FUNCTION });

  const mappings = await lambda.send(new ListEventSourceMappingsCommand({ FunctionName: FUNCTION }));
  if (!mappings.EventSourceMappings?.length) {
    await lambda.send(
      new CreateEventSourceMappingCommand({
        FunctionName: FUNCTION,
        EventSourceArn: queueArn,
        BatchSize: 1,
        FunctionResponseTypes: ["ReportBatchItemFailures"],
      }),
    );
  }
}

const pullRequest = (number: number, headSha: string): FakePullRequest => ({
  number,
  title: "README を直す",
  body: "typo を直します。",
  draft: false,
  state: "open",
  user: { login: OWNER, type: "User" },
  head: { sha: headSha, ref: `fix-${number}`, repo: { full_name: `${OWNER}/${REPO}` } },
  base: { sha: "base", ref: "main", repo: { full_name: `${OWNER}/${REPO}` } },
  labels: [],
  changed_files: 1,
});

const readme: FakeFile = {
  filename: "README.md",
  status: "modified",
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: "@@ -1 +1 @@\n-# approve-gtae\n+# approve-gate",
};

async function stubPullRequest(number: number, headSha: string, files: FakeFile[]): Promise<void> {
  const stubs = [
    { request: { method: "GET", urlPath: `${REPO_PATH}/pulls/${number}` }, response: pullRequest(number, headSha) },
    {
      request: { method: "GET", urlPath: `${REPO_PATH}/pulls/${number}/files` },
      response: files.map((file) => ({
        sha: null,
        contents_url: `${WIREMOCK}/contents/${file.filename}?ref=${headSha}`,
        ...file,
      })),
    },
    {
      request: {
        method: "POST",
        urlPath: `${REPO_PATH}/check-runs`,
        bodyPatterns: [{ matchesJsonPath: `$[?(@.head_sha == '${headSha}')]` }],
      },
      response: { id: number, head_sha: headSha },
      status: 201,
    },
  ];
  for (const { request, response, status } of stubs) {
    await call(WIREMOCK, "/__admin/mappings", { request, response: { status: status ?? 200, jsonBody: response } });
  }
}

async function openPullRequest(number: number, ...scenarios: Scenario[]): Promise<void> {
  await openPullRequestWith(number, [readme], ...scenarios);
}

async function openPullRequestWith(number: number, files: FakeFile[], ...scenarios: Scenario[]): Promise<void> {
  const headSha = `head-${number}-${Date.now()}`;
  await stubPullRequest(number, headSha, files);
  if (scenarios.length) await call(ANTHROPIC, "/_control/scenarios", scenarios);
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify({
        Data: {
          action: "opened",
          installation: { id: INSTALLATION_ID },
          repository: { name: REPO, owner: { login: OWNER } },
          pull_request: { number, head: { sha: headSha } },
        },
        Metadata: { "x-github-event": "pull_request" },
      }),
    }),
  );
}

interface CheckRunUpdate {
  status?: string;
  conclusion?: string;
  output?: { title: string; summary: string; annotations?: unknown[] };
}

async function completedCheck(number: number): Promise<CheckRunUpdate> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const updates = (await githubRequests("PATCH", `${REPO_PATH}/check-runs/${number}`)).map(
      (r) => JSON.parse(r.body) as CheckRunUpdate,
    );
    const completed = updates.find((u) => u.status === "completed");
    if (completed) return completed;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`check run for #${number} did not complete`);
}

async function comments(number: number): Promise<string[]> {
  return (await githubRequests("POST", `${REPO_PATH}/issues/${number}/comments`)).map(
    (r) => (JSON.parse(r.body) as { body: string }).body,
  );
}

before(async () => {
  await call(WIREMOCK, "/__admin/reset", {});
  await call(ANTHROPIC, "/_control/reset", {});
  await deploy();
});

test("a clean review passes the check without a comment", async () => {
  await openPullRequest(1);
  const check = await completedCheck(1);
  assert.equal(check.conclusion, "success");
  assert.match(
    check.output?.summary ?? "",
    /設定を読んだコミット: `0123456789abcdef0123456789abcdef01234567`）[\s\S]*approve-gate のバージョン: `dev`$/,
  );
  const [created] = await githubRequests("POST", `${REPO_PATH}/check-runs`);
  assert.ok(created);
  assert.equal((JSON.parse(created.body) as { name: string }).name, "approve-gate");
  const [review] = await githubRequests("POST", `${REPO_PATH}/pulls/1/reviews`);
  assert.ok(review);
  assert.equal((JSON.parse(review.body) as { event: string }).event, "APPROVE");
  assert.deepEqual(await comments(1), []);
});

test("the App JWT is signed by the KMS key", async () => {
  const [minted] = await githubRequests("POST", `/app/installations/${INSTALLATION_ID}/access_tokens`);
  assert.ok(minted);
  const authorization = Object.entries(minted.headers).find(([name]) => name.toLowerCase() === "authorization")?.[1];
  const [header, claims, signature] = String(authorization)
    .replace(/^bearer /i, "")
    .split(".");
  const { PublicKey } = await kms.send(new GetPublicKeyCommand({ KeyId: keyId }));
  assert.ok(PublicKey);
  const publicKey = createPublicKey({ key: Buffer.from(PublicKey), format: "der", type: "spki" });
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, String(signature), "base64url"));
  assert.equal(JSON.parse(Buffer.from(String(claims), "base64url").toString()).iss, APP_ID);
});

test("Claude is called with a token exchanged for the identity token from STS", async () => {
  const exchanges = (await (await call(ANTHROPIC, "/_control/exchanges")).json()) as {
    body: { assertion: string; federation_rule_id: string };
  }[];
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0]?.body.federation_rule_id, FEDERATION_RULE_ID);
  const claims = JSON.parse(Buffer.from(String(exchanges[0]?.body.assertion.split(".")[1]), "base64url").toString());
  assert.equal(claims.aud, "https://api.anthropic.com");
  const authorizations = (await (await call(ANTHROPIC, "/_control/authorizations")).json()) as string[];
  assert.deepEqual(authorizations, ["Bearer sk-ant-oat01-fake-1"]);
});

test("a finding hands the PR to a human and comments on it", async () => {
  await openPullRequest(2, {
    kind: "review",
    review: {
      summary: "鍵が含まれている",
      findings: [{ rule_id: "no-secrets", path: "README.md", line: 1, message: "API キーが書かれている" }],
      needs_human_reason: null,
    },
  });
  const check = await completedCheck(2);
  assert.equal(check.conclusion, "action_required");
  assert.equal(check.output?.annotations?.length, 1);
  assert.deepEqual(await githubRequests("POST", `${REPO_PATH}/pulls/2/reviews`), []);
  assert.equal((await githubRequests("GET", `${REPO_PATH}/pulls/2/reviews`)).length, 1);
  const [comment] = await comments(2);
  assert.ok(comment);
  assert.match(comment, /<!-- approve-gate -->/);
  assert.match(comment, /API キーが書かれている/);
});

test("an API error that a retry cannot fix leaves the decision to a human", async () => {
  await openPullRequest(3, {
    kind: "error",
    status: 400,
    type: "invalid_request_error",
    message: "Your credit balance is too low",
  });
  const check = await completedCheck(3);
  assert.equal(check.conclusion, "action_required");
  assert.match(check.output?.summary ?? "", /credit balance is too low/);
});

test("a check that hands the PR to a human skips Claude", async () => {
  const before = ((await (await call(ANTHROPIC, "/_control/requests")).json()) as unknown[]).length;
  await openPullRequestWith(4, [
    {
      filename: "deploy/key.pem",
      status: "added",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -0,0 +1 @@\n+-----BEGIN OPENSSH PRIVATE KEY-----",
    },
  ]);
  const check = await completedCheck(4);
  assert.equal(check.conclusion, "action_required");
  assert.match(check.output?.summary ?? "", /known-secret-formats/);
  const after = ((await (await call(ANTHROPIC, "/_control/requests")).json()) as unknown[]).length;
  assert.equal(after, before);
});
