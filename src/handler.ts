import Anthropic from "@anthropic-ai/sdk";
import { createAppAuth } from "@octokit/auth-app";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { resolve } from "node:path";
import { CHECK_NAME, jobFromDelivery, skipReason, type Job } from "./delivery.ts";
import { runGate } from "./gate.ts";
import { GitHub } from "./github.ts";
import { review } from "./review.ts";
import { loadStandardRules } from "./standard-rules.ts";
import { COMMENT_MARKER, commentBody, humanOutcome, shouldComment, type Outcome } from "./verdict.ts";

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

const appId = Number(env("GITHUB_APP_ID"));
const rulesDir = resolve(process.env.RULES_DIR ?? "rules");
const effort = (process.env.REVIEW_EFFORT ?? "medium") as "low" | "medium" | "high";

async function installationToken(installationId: number): Promise<string> {
  const auth = createAppAuth({ appId, privateKey: await parameter(env("GITHUB_APP_PRIVATE_KEY_PARAMETER")) });
  return (await auth({ type: "installation", installationId })).token;
}

async function comment(github: GitHub, job: Job, outcome: Outcome): Promise<void> {
  try {
    const existing = await github.findComment(job.number, COMMENT_MARKER, appId);
    if (shouldComment(outcome, existing !== null)) await github.upsertComment(job.number, existing, commentBody(outcome, job.headSha));
  } catch (error) {
    console.warn(JSON.stringify({ job, commentError: String(error) }));
  }
}

async function handle(job: Job): Promise<void> {
  const github = new GitHub(await installationToken(job.installationId), job.owner, job.repo);
  const pr = await github.pull(job.number);
  const skip = skipReason(job, pr, await github.hasCheck(CHECK_NAME, job.headSha, appId));
  if (skip) {
    console.log(JSON.stringify({ job, skip }));
    return;
  }

  const anthropic = new Anthropic({ apiKey: await parameter(env("ANTHROPIC_API_KEY_PARAMETER")) });
  const checkId = await github.startCheck(CHECK_NAME, job.headSha);
  try {
    const result = await runGate(`${job.owner}/${job.repo}`, pr, {
      files: () => github.files(job.number),
      fileAt: (path, ref) => github.fileAt(path, ref),
      standardRules: (set) => loadStandardRules(rulesDir, set),
      review: (rules, context) => review(anthropic, rules, context, effort),
    });
    await github.finishCheck(checkId, result.outcome);
    await comment(github, job, result.outcome);
    console.log(JSON.stringify({ job, verdict: result.outcome.verdict, costUsd: result.costUsd }));
  } catch (error) {
    console.error(JSON.stringify({ job, error: String(error) }));
    const outcome = humanOutcome(`gate がエラーで止まった: ${(error as Error).message}\n\nやり直すときは check run の Re-run を使う。`);
    await github.finishCheck(checkId, outcome);
    await comment(github, job, outcome);
  }
}

export async function handler(event: SqsEvent): Promise<SqsBatchResponse> {
  const batchItemFailures: SqsBatchResponse["batchItemFailures"] = [];
  for (const record of event.Records) {
    try {
      const job = jobFromDelivery(record.body);
      if (job) await handle(job);
    } catch (error) {
      console.error(JSON.stringify({ messageId: record.messageId, error: String(error) }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
