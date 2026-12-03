import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { before, test } from "node:test";
import {
  CreateEventSourceMappingCommand,
  CreateFunctionCommand,
  DeleteFunctionCommand,
  LambdaClient,
  ListEventSourceMappingsCommand,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { CreateQueueCommand, GetQueueAttributesCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { Scenario } from "../fakes/anthropic.ts";
import type { FakeCheckRun, FakeComment, FakeFile, FakePullRequest } from "../fakes/github.ts";
import type { PullRequestSetup } from "../fakes/server.ts";

const AWS_ENDPOINT = process.env.E2E_AWS_ENDPOINT ?? "http://localhost:4566";
const FAKES = process.env.E2E_FAKES_URL ?? "http://localhost:8080";
const FAKES_FROM_LAMBDA = "http://fakes:8080";
const FUNCTION = "approve-gate";
const APP_ID = 42;
const OWNER = "naoki";
const REPO = "sandbox";
const INSTALLATION_ID = 7;

const aws = {
  endpoint: AWS_ENDPOINT,
  region: "us-east-1",
  ...(process.env.AWS_SHARED_CREDENTIALS_FILE ? {} : { credentials: { accessKeyId: "test", secretAccessKey: "test" } }),
};
const lambda = new LambdaClient(aws);
const sqs = new SQSClient(aws);
const ssm = new SSMClient(aws);
let queueUrl = "";

async function fakes(path: string, body?: unknown): Promise<Response> {
  const response = await fetch(`${FAKES}/_control${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `${path}: ${response.status}`);
  return response;
}

async function deploy(): Promise<void> {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  });
  for (const [Name, Value] of [
    ["/approve-gate/github-app-private-key", String(privateKey)],
    ["/approve-gate/anthropic-api-key", "sk-ant-fake"],
  ]) {
    await ssm.send(new PutParameterCommand({ Name, Value, Type: "SecureString", Overwrite: true }));
  }

  queueUrl =
    (await sqs.send(new CreateQueueCommand({ QueueName: "approve-gate", Attributes: { VisibilityTimeout: "360" } })))
      .QueueUrl ?? "";
  const queueArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["QueueArn"] })))
    .Attributes?.QueueArn;

  await lambda.send(new DeleteFunctionCommand({ FunctionName: FUNCTION })).catch(() => undefined);
  await lambda.send(
    new CreateFunctionCommand({
      FunctionName: FUNCTION,
      Runtime: (process.env.E2E_RUNTIME ?? "nodejs24.x") as "nodejs24.x",
      Handler: "handler.handler",
      Role: "arn:aws:iam::000000000000:role/approve-gate",
      Code: process.env.E2E_CODE_ZIP
        ? { ZipFile: readFileSync(process.env.E2E_CODE_ZIP) }
        : { S3Bucket: "hot-reload", S3Key: resolve("dist") },
      Timeout: 60,
      Environment: {
        Variables: {
          GITHUB_APP_ID: String(APP_ID),
          GITHUB_APP_PRIVATE_KEY_PARAMETER: "/approve-gate/github-app-private-key",
          ANTHROPIC_API_KEY_PARAMETER: "/approve-gate/anthropic-api-key",
          GITHUB_API_URL: `${FAKES_FROM_LAMBDA}/github`,
          ANTHROPIC_BASE_URL: `${FAKES_FROM_LAMBDA}/anthropic`,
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
  user: { login: OWNER },
  head: { sha: headSha, ref: `fix-${number}` },
  base: { sha: "base", ref: "main" },
});

const readme: FakeFile = {
  filename: "README.md",
  status: "modified",
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: "@@ -1 +1 @@\n-# approve-gtae\n+# approve-gate",
};

async function openPullRequest(number: number, ...scenarios: Scenario[]): Promise<string> {
  const headSha = `head-${number}-${Date.now()}`;
  const setup: PullRequestSetup = { owner: OWNER, repo: REPO, pr: pullRequest(number, headSha), files: [readme] };
  await fakes("/github/pulls", setup);
  if (scenarios.length) await fakes("/anthropic/scenarios", scenarios);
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
  return headSha;
}

async function completedCheck(headSha: string): Promise<FakeCheckRun> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const runs = (await (await fakes("/github/check-runs")).json()) as FakeCheckRun[];
    const run = runs.find((r) => r.head_sha === headSha && r.status === "completed");
    if (run) return run;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`check run for ${headSha} did not complete`);
}

async function comments(number: number): Promise<FakeComment[]> {
  return (await (await fakes(`/github/comments?owner=${OWNER}&repo=${REPO}&number=${number}`)).json()) as FakeComment[];
}

before(async () => {
  await fakes("/reset", {});
  await deploy();
});

test("a clean review passes the check without a comment", async () => {
  const run = await completedCheck(await openPullRequest(1));
  assert.equal(run.conclusion, "success");
  assert.equal(run.app.id, APP_ID);
  assert.deepEqual(await comments(1), []);
});

test("a blocking finding fails the check and comments on the pull request", async () => {
  const run = await completedCheck(
    await openPullRequest(2, {
      kind: "review",
      review: {
        summary: "鍵が含まれている",
        findings: [{ rule_id: "no-secrets", path: "README.md", line: 1, message: "API キーが書かれている" }],
        needs_human_reason: null,
      },
    }),
  );
  assert.equal(run.conclusion, "failure");
  assert.equal(run.annotations.length, 1);
  const [comment] = await comments(2);
  assert.match(comment.body, /<!-- approve-gate -->/);
  assert.match(comment.body, /API キーが書かれている/);
});

test("an API error leaves the decision to a human", async () => {
  const run = await completedCheck(
    await openPullRequest(3, { kind: "error", status: 529, type: "overloaded_error", message: "Overloaded" }),
  );
  assert.equal(run.conclusion, "action_required");
});
