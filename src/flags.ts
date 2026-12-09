import {
  type Client,
  ErrorCode,
  type EvaluationContext,
  FlagNotFoundError,
  GeneralError,
  type JsonValue,
  OpenFeature,
  ParseError,
  type Provider,
  type ResolutionDetails,
  StandardResolutionReasons,
  TypeMismatchError,
} from "@openfeature/server-sdk";
import { z } from "zod";
import type { Switch } from "./worker.ts";

export const STOP_FLAG = "stop_gate";
export const OBSERVE_FLAG = "observe_all";

const Flags = z.record(z.string(), z.looseObject({ enabled: z.boolean(), _variant: z.string().optional() }));

export interface FlagSource {
  agentUrl: string;
  application: string;
  environment: string;
  profile: string;
}

const CONTEXT_KEY = /^[A-Za-z_]+$/;
const CONTEXT_VALUE = /^[\w./@-]+$/;

export class AppConfigAgentProvider implements Provider {
  readonly metadata = { name: "aws-appconfig-agent" } as const;
  readonly runsOn = "server" as const;
  private readonly url: string;

  constructor(source: FlagSource) {
    const [application, environment, profile] = [source.application, source.environment, source.profile].map(
      encodeURIComponent,
    );
    this.url = `${source.agentUrl}/applications/${application}/environments/${environment}/configurations/${profile}`;
  }

  async resolveBooleanEvaluation(flagKey: string, _default: boolean, context: EvaluationContext) {
    const response = await fetch(this.url, { headers: contextHeaders(context), signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new GeneralError(`AppConfig を読めない: ${response.status} ${await response.text()}`);
    const parsed = Flags.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new ParseError(`AppConfig の feature flag の形が違う: ${z.prettifyError(parsed.error)}`);
    const flag = parsed.data[flagKey];
    if (!flag) throw new FlagNotFoundError(`${flagKey} というフラグはない`);
    return {
      value: flag.enabled,
      reason: flag._variant ? StandardResolutionReasons.TARGETING_MATCH : StandardResolutionReasons.STATIC,
      ...(flag._variant ? { variant: flag._variant } : {}),
    } satisfies ResolutionDetails<boolean>;
  }

  resolveStringEvaluation(flagKey: string): Promise<ResolutionDetails<string>> {
    return notBoolean(flagKey);
  }

  resolveNumberEvaluation(flagKey: string): Promise<ResolutionDetails<number>> {
    return notBoolean(flagKey);
  }

  resolveObjectEvaluation<T extends JsonValue>(flagKey: string): Promise<ResolutionDetails<T>> {
    return notBoolean(flagKey);
  }
}

async function notBoolean(flagKey: string): Promise<never> {
  throw new TypeMismatchError(`${flagKey}: AppConfig の feature flag は真偽値で読む`);
}

function contextHeaders(context: EvaluationContext): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(context)) {
    if (CONTEXT_KEY.test(key) && typeof value === "string" && CONTEXT_VALUE.test(value))
      headers.append("Context", `${key}=${value}`);
  }
  return headers;
}

export function flagClient(source: FlagSource): Client {
  const domain = `approve-gate:${source.application}/${source.environment}/${source.profile}`;
  OpenFeature.setProvider(domain, new AppConfigAgentProvider(source));
  return OpenFeature.getClient(domain);
}

async function enabled(client: Client, flag: string, repository: string): Promise<boolean> {
  const details = await client.getBooleanDetails(flag, false, { repository });
  if (details.errorCode && details.errorCode !== ErrorCode.FLAG_NOT_FOUND)
    throw new Error(`feature flag ${flag} を読めない: ${details.errorMessage}`);
  return details.value;
}

export async function readSwitch(client: Client, repository: string): Promise<Switch> {
  if (await enabled(client, STOP_FLAG, repository)) return "off";
  if (await enabled(client, OBSERVE_FLAG, repository)) return "observe";
  return "on";
}
