import { resolve } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { GetParameterCommand, type GetParameterCommandOutput } from "@aws-sdk/client-ssm";
import { createAppAuth } from "@octokit/auth-app";
import { request } from "@octokit/request";
import { z } from "zod";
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
    GITHUB_APP_PRIVATE_KEY_PARAMETER: z.string().min(1),
    ANTHROPIC_API_KEY_PARAMETER: z.string().min(1),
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

export interface ParameterStore {
  send(command: GetParameterCommand): Promise<Pick<GetParameterCommandOutput, "Parameter">>;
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
  ssm: ParameterStore,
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

  const parameters = new Map<string, Promise<string>>();
  const parameter = (name: string): Promise<string> => {
    let value = parameters.get(name);
    if (!value) {
      value = ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true })).then(({ Parameter }) => {
        if (!Parameter?.Value) throw new Error(`SSM parameter ${name} is empty`);
        return Parameter.Value;
      });
      value.catch(() => parameters.delete(name));
      parameters.set(name, value);
    }
    return value;
  };

  const deps: WorkerDeps = {
    appId: config.GITHUB_APP_ID,
    allowedOwners: config.ALLOWED_OWNERS ?? null,
    model: MODEL,
    effort: config.REVIEW_EFFORT,
    version: readVersion(resolve(rulesDir, "..", "version")),
    async github(job) {
      const auth = createAppAuth({
        appId: config.GITHUB_APP_ID,
        privateKey: await parameter(config.GITHUB_APP_PRIVATE_KEY_PARAMETER),
        request: request.defaults({ baseUrl: config.GITHUB_API_URL }),
      });
      const { token } = await auth({ type: "installation", installationId: job.installationId });
      return new GitHub(token, job.owner, job.repo, config.GITHUB_API_URL);
    },
    async review(rules, context, deadline) {
      const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
      const anthropic = new Anthropic({ apiKey: await parameter(config.ANTHROPIC_API_KEY_PARAMETER) });
      return review(anthropic, rules, context, config.REVIEW_EFFORT, signal);
    },
    standardRules: (set) => loadStandardRules(rulesDir, set),
    gateSwitch: async (repository) => (flags ? readSwitch(flags, repository) : "on"),
    now: Date.now,
    log,
  };

  const redeliver = async () => {
    const privateKey = await parameter(config.GITHUB_APP_PRIVATE_KEY_PARAMETER);
    const api = await hookApi(config.GITHUB_APP_ID, privateKey, config.GITHUB_API_URL);
    return redeliverFailed(api, Date.now() - LOOKBACK_MS, log);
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
