import { z } from "zod";
import type { Switch } from "./worker.ts";

export const STOP_FLAG = "stop_gate";
export const OBSERVE_FLAG = "observe_all";

const Flags = z.record(z.string(), z.looseObject({ enabled: z.boolean() }));

export interface FlagSource {
  agentUrl: string;
  application: string;
  environment: string;
  profile: string;
}

export async function readSwitch(source: FlagSource): Promise<Switch> {
  const path = [source.application, source.environment, source.profile].map(encodeURIComponent);
  const url = `${source.agentUrl}/applications/${path[0]}/environments/${path[1]}/configurations/${path[2]}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!response.ok)
    throw new Error(`AppConfig の feature flag を読めない: ${response.status} ${await response.text()}`);
  const parsed = Flags.safeParse(await response.json());
  if (!parsed.success) throw new Error(`AppConfig の feature flag の形が違う: ${z.prettifyError(parsed.error)}`);
  if (parsed.data[STOP_FLAG]?.enabled) return "off";
  if (parsed.data[OBSERVE_FLAG]?.enabled) return "observe";
  return "on";
}
