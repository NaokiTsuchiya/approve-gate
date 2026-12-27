import { createAppAuth } from "@octokit/auth-app";
import { request } from "@octokit/request";

export const LOOKBACK_MS = 3 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;

export interface HookDelivery {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status: string;
}

export interface HookApi {
  page(cursor: string | null): Promise<{ deliveries: HookDelivery[]; next: string | null }>;
  redeliver(id: number): Promise<void>;
}

export function nextCursor(link: string | undefined): string | null {
  const next = link?.match(/<([^>]+)>; rel="next"/)?.[1];
  return next === undefined ? null : new URL(next).searchParams.get("cursor");
}

export async function hookApi(
  appId: number,
  privateKey: string,
  baseUrl: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<HookApi> {
  const { token } = await createAppAuth({ appId, privateKey })({ type: "app" });
  const api = request.defaults({ baseUrl, headers: { authorization: `Bearer ${token}` } });
  const signal = () => AbortSignal.timeout(timeoutMs);
  return {
    async page(cursor) {
      const response = await api("GET /app/hook/deliveries", {
        per_page: 100,
        ...(cursor === null ? {} : { cursor }),
        request: { signal: signal() },
      });
      const deliveries = response.data.map(({ id, guid, delivered_at, redelivery, status }) => ({
        id: Number(id),
        guid,
        delivered_at,
        redelivery,
        status,
      }));
      return { deliveries, next: nextCursor(response.headers.link) };
    },
    async redeliver(id) {
      await api("POST /app/hook/deliveries/{delivery_id}/attempts", {
        delivery_id: id,
        request: { signal: signal() },
      });
    },
  };
}

export function undelivered(deliveries: HookDelivery[], since: number): number[] {
  const attempts = Map.groupBy(
    deliveries.filter((delivery) => Date.parse(delivery.delivered_at) >= since),
    (delivery) => delivery.guid,
  );
  return [...attempts.values()]
    .filter((group) => group.every((attempt) => attempt.status !== "OK"))
    .flatMap((group) => group.filter((attempt) => !attempt.redelivery))
    .map((original) => original.id);
}

export interface Redelivered {
  seen: number;
  redelivered: number[];
  failed: number[];
}

export async function redeliverFailed(
  api: HookApi,
  since: number,
  log: (entry: Record<string, unknown>) => void,
): Promise<Redelivered> {
  const deliveries: HookDelivery[] = [];
  for (let cursor: string | null = null; ; ) {
    const page = await api.page(cursor);
    deliveries.push(...page.deliveries);
    const reachedOlder = page.deliveries.some((delivery) => Date.parse(delivery.delivered_at) < since);
    if (page.next === null || reachedOlder) break;
    cursor = page.next;
  }
  const result: Redelivered = { seen: deliveries.length, redelivered: [], failed: [] };
  for (const id of undelivered(deliveries, since)) {
    try {
      await api.redeliver(id);
      result.redelivered.push(id);
    } catch (error) {
      log({ event: "redeliver-error", delivery: id, error: String(error) });
      result.failed.push(id);
    }
  }
  log({ event: "redelivered", ...result });
  return result;
}
