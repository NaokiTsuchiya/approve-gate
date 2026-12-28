import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { KMSClient } from "@aws-sdk/client-kms";
import { STSClient } from "@aws-sdk/client-sts";
import { createAppAuth } from "@octokit/auth-app";
import { request } from "@octokit/request";
import { z } from "zod";
import { ANTHROPIC_API, federated, kmsJwt, type Signer, type TokenIssuer } from "./credentials.ts";
import { flagClient, readSwitch } from "./flags.ts";
import { GitHub } from "./github.ts";
import { hookApi, LOOKBACK_MS, type Redelivered, redeliverFailed } from "./redeliver.ts";
import { MODEL, review } from "./review.ts";
import { loadStandardRules } from "./standard-rules.ts";
import { readVersion } from "./version.ts";
import { processRecords, type SqsRecord, type WorkerDeps } from "./worker.ts";

const Config = z
  .object({
    GITHUB_APP_ID: z.coerce.number().int().positive(),
    GITHUB_APP_KMS_KEY_ID: z.string().min(1),
    ANTHROPIC_FEDERATION_RULE_ID: z.string().min(1),
    ANTHROPIC_ORGANIZATION_ID: z.string().min(1),
    ANTHROPIC_SERVICE_ACCOUNT_ID: z.string().min(1).optional(),
    ANTHROPIC_WORKSPACE_ID: z.string().min(1).optional(),
    ANTHROPIC_BASE_URL: z.url({ protocol: /^https$/ }).default(ANTHROPIC_API),
    GITHUB_API_URL: z.url().default("https://api.github.com"),
    RULES_DIR: z.string().min(1).default("rules"),
    REVIEW_EFFORT: z.enum(["low", "medium", "high"]).default("medium"),
    ALLOWED_OWNERS: z
      .string()
      .transform((list) => list.split(",").map((owner) => owner.trim().toLowerCase()))
      .pipe(z.array(z.string().min(1, "owner をカンマ区切りで 1 つ以上書く")))
      .optional(),
    APPCONFIG_AGENT_URL: z.url().default("http://localhost:2772"),
    APPCONFIG_APPLICATION: z.string().min(1).optional(),
    APPCONFIG_ENVIRONMENT: z.string().min(1).optional(),
    APPCONFIG_PROFILE: z.string().min(1).optional(),
  })
  .refine(
    (c) =>
      [c.APPCONFIG_APPLICATION, c.APPCONFIG_ENVIRONMENT, c.APPCONFIG_PROFILE].every((v) => v === undefined) ||
      [c.APPCONFIG_APPLICATION, c.APPCONFIG_ENVIRONMENT, c.APPCONFIG_PROFILE].every((v) => v !== undefined),
    {
      message: "APPCONFIG_APPLICATION・APPCONFIG_ENVIRONMENT・APPCONFIG_PROFILE は 3 つともそろえるか、どれも書かない",
    },
  );

export interface AwsClients {
  sts: TokenIssuer;
  kms: Signer;
}

export function awsClients(): AwsClients {
  return { sts: new STSClient({}), kms: new KMSClient({}) };
}

const CLOSE_RESERVE_MS = 30_000;

export interface InvocationContext {
  getRemainingTimeInMillis(): number;
}

export interface Handler {
  (
    event: { Records: SqsRecord[] },
    context: InvocationContext,
  ): Promise<{ batchItemFailures: { itemIdentifier: string }[] }>;
  (event: { task: "redeliver" }, context: InvocationContext): Promise<Redelivered>;
}

export function createHandler(
  env: Record<string, string | undefined>,
  aws: AwsClients,
  log: WorkerDeps["log"] = (entry) => console.log(JSON.stringify(entry)),
): Handler {
  const parsed = Config.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `invalid environment: ${parsed.error.issues.map((i) => `${String(i.path)} ${i.message}`).join("; ")}`,
    );
  }
  const config = parsed.data;
  const rulesDir = resolve(config.RULES_DIR);
  if (!loadStandardRules(rulesDir, "standard")?.some((rule) => rule.locked)) {
    throw new Error(`invalid rules: ${rulesDir}/standard is missing or has no locked rule`);
  }

  const flags = config.APPCONFIG_APPLICATION
    ? flagClient({
        agentUrl: config.APPCONFIG_AGENT_URL,
        application: config.APPCONFIG_APPLICATION,
        environment: config.APPCONFIG_ENVIRONMENT as string,
        profile: config.APPCONFIG_PROFILE as string,
      })
    : null;

  const appAuth = createAppAuth({
    appId: config.GITHUB_APP_ID,
    createJwt: kmsJwt(aws.kms, config.GITHUB_APP_KMS_KEY_ID, Date.now),
    request: request.defaults({ baseUrl: config.GITHUB_API_URL }),
  });

  const claude = new Anthropic({
    baseURL: config.ANTHROPIC_BASE_URL,
    credentials: federated(aws.sts, {
      baseUrl: config.ANTHROPIC_BASE_URL,
      ruleId: config.ANTHROPIC_FEDERATION_RULE_ID,
      organizationId: config.ANTHROPIC_ORGANIZATION_ID,
      serviceAccountId: config.ANTHROPIC_SERVICE_ACCOUNT_ID,
      workspaceId: config.ANTHROPIC_WORKSPACE_ID,
    }),
  });

  const deps: WorkerDeps = {
    appId: config.GITHUB_APP_ID,
    allowedOwners: config.ALLOWED_OWNERS ?? null,
    model: MODEL,
    effort: config.REVIEW_EFFORT,
    version: readVersion(resolve(rulesDir, "..", "version")),
    async github(job) {
      const { token } = await appAuth({ type: "installation", installationId: job.installationId });
      return new GitHub(token, job.owner, job.repo, config.GITHUB_API_URL);
    },
    async review(rules, context, deadline) {
      const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      return review(claude, rules, context, config.REVIEW_EFFORT, signal);
    },
    standardRules: (set) => loadStandardRules(rulesDir, set),
    gateSwitch: async (repository) => (flags ? readSwitch(flags, repository) : "on"),
    now: Date.now,
    log,
  };

  const redeliver = async () => {
    const { token } = await appAuth({ type: "app" });
    return redeliverFailed(hookApi(token, config.GITHUB_API_URL), Date.now() - LOOKBACK_MS, log);
  };

  const handle = async (event: { Records?: SqsRecord[]; task?: unknown }, context: InvocationContext) => {
    if (event.Records) {
      const deadline = Date.now() + context.getRemainingTimeInMillis() - CLOSE_RESERVE_MS;
      const failed = await processRecords(event.Records, deps, deadline);
      return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
    }
    if (event.task === "redeliver") return redeliver();
    throw new Error(`unknown event: ${Object.keys(event).join(", ")}`);
  };
  return handle as Handler;
}
