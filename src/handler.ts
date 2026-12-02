import Anthropic from "@anthropic-ai/sdk";
import { createAppAuth } from "@octokit/auth-app";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { resolve } from "node:path";
import { DynamoBudget } from "./budget.ts";
import { CHECK_NAME, jobFromDelivery, type Job } from "./delivery.ts";
import { runGate } from "./gate.ts";
import { GitHub } from "./github.ts";
import { review } from "./review.ts";
import { loadStandardRules } from "./standard-rules.ts";
import { humanOutcome } from "./verdict.ts";

interface SqsEvent {
  Records: { messageId: string; body: string }[];
}

interface SqsBatchResponse {
  batchItemFailures: { itemIdentifier: string }[];
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const ssm = new SSMClient({});
const parameters = new Map<string, Promise<string>>();

function parameter(name: string): Promise<string> {
  if (!parameters.has(name)) {
    parameters.set(
      name,
      ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true })).then((r) => r.Parameter?.Value ?? ""),
    );
  }
  return parameters.get(name)!;
}

const budget = new DynamoBudget(new DynamoDBClient({}), env("BUDGET_TABLE"));
const rulesDir = resolve(process.env.RULES_DIR ?? "rules");
const effort = (process.env.REVIEW_EFFORT ?? "medium") as "low" | "medium" | "high";

async function installationToken(installationId: number): Promise<string> {
  const auth = createAppAuth({ appId: env("GITHUB_APP_ID"), privateKey: await parameter(env("GITHUB_APP_PRIVATE_KEY_PARAMETER")) });
  return (await auth({ type: "installation", installationId })).token;
}

async function process_(job: Job): Promise<void> {
  const github = new GitHub(await installationToken(job.installationId), job.owner, job.repo);
  const anthropic = new Anthropic({ apiKey: await parameter(env("ANTHROPIC_API_KEY_PARAMETER")) });

  const pr = await github.pull(job.number);
  if (pr.state !== "open") return;
  const checkId = await github.startCheck(CHECK_NAME, pr.head.sha);

  try {
    const result = await runGate(`${job.owner}/${job.repo}`, job.number, {
      pull: async () => pr,
      files: () => github.files(job.number),
      fileAt: (path, ref) => github.fileAt(path, ref),
      standardRules: (set) => loadStandardRules(rulesDir, set),
      review: (rules, context) => review(anthropic, rules, context, effort),
      budget,
      monthlyLimitUsd: Number(process.env.MONTHLY_LIMIT_USD ?? "50"),
    });
    await github.finishCheck(checkId, result.outcome);
    console.log(JSON.stringify({ job, verdict: result.outcome.verdict, costUsd: result.costUsd }));
  } catch (error) {
    await github.finishCheck(checkId, humanOutcome(`gate がエラーで止まった: ${(error as Error).message}`));
    throw error;
  }
}

export async function handler(event: SqsEvent): Promise<SqsBatchResponse> {
  const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
  for (const record of event.Records) {
    try {
      const job = jobFromDelivery(record.body);
      if (job) await process_(job);
    } catch (error) {
      console.error(JSON.stringify({ messageId: record.messageId, error: String(error) }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
