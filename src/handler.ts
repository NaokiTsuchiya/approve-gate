import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createAppAuth } from "@octokit/auth-app";
import { request } from "@octokit/request";
import { GitHub } from "./github.ts";
import { review } from "./review.ts";
import { loadStandardRules } from "./standard-rules.ts";
import { processRecords, type SqsRecord, type WorkerDeps } from "./worker.ts";

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const ssm = new SSMClient({});
const parameters = new Map<string, Promise<string>>();

function parameter(name: string): Promise<string> {
  let value = parameters.get(name);
  if (!value) {
    value = ssm
      .send(new GetParameterCommand({ Name: name, WithDecryption: true }))
      .then((r) => r.Parameter?.Value ?? "");
    parameters.set(name, value);
  }
  return value;
}

const appId = Number(env("GITHUB_APP_ID"));
const githubApiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
const rulesDir = resolve(process.env.RULES_DIR ?? "rules");
const effort = (process.env.REVIEW_EFFORT ?? "medium") as "low" | "medium" | "high";

const deps: WorkerDeps = {
  appId,
  async github(job) {
    const auth = createAppAuth({
      appId,
      privateKey: await parameter(env("GITHUB_APP_PRIVATE_KEY_PARAMETER")),
      request: request.defaults({ baseUrl: githubApiUrl }),
    });
    const { token } = await auth({ type: "installation", installationId: job.installationId });
    return new GitHub(token, job.owner, job.repo, githubApiUrl);
  },
  async review(rules, context) {
    const anthropic = new Anthropic({ apiKey: await parameter(env("ANTHROPIC_API_KEY_PARAMETER")) });
    return review(anthropic, rules, context, effort);
  },
  standardRules: (set) => loadStandardRules(rulesDir, set),
  log: (entry) => console.log(JSON.stringify(entry)),
};

export async function handler(event: {
  Records: SqsRecord[];
}): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const failed = await processRecords(event.Records, deps);
  return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
}
