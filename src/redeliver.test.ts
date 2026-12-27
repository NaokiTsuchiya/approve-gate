import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { withFakes } from "../fakes/msw.ts";
import { type HookApi, type HookDelivery, hookApi, nextCursor, redeliverFailed, undelivered } from "./redeliver.ts";

const SINCE = Date.parse("2026-01-01T03:00:00Z");
const at = (minutes: number) => new Date(SINCE + minutes * 60 * 1000).toISOString();

let nextId = 1;
const delivery = (guid: string, minutes: number, status = "Failed", redelivery = false): HookDelivery => ({
  id: nextId++,
  guid,
  delivered_at: at(minutes),
  redelivery,
  status,
});

test("a delivery that never succeeded is redelivered by its original attempt", () => {
  const lost = delivery("lost", 10);
  const retried = delivery("retried", 20);
  const deliveries = [
    lost,
    delivery("fine", 11, "OK"),
    retried,
    delivery("retried", 30, "Failed", true),
    delivery("recovered", 12),
    delivery("recovered", 40, "OK", true),
  ];
  assert.deepEqual(undelivered(deliveries, SINCE), [lost.id, retried.id]);
  assert.deepEqual(undelivered(deliveries.toReversed(), SINCE), [retried.id, lost.id]);
  assert.deepEqual(undelivered([], SINCE), []);
});

test("a status other than OK counts as not delivered, whatever it says", () => {
  const invalid = delivery("a", 1, "Invalid HTTP Response: 503");
  const lower = delivery("b", 1, "ok");
  assert.deepEqual(undelivered([invalid, lower], SINCE), [invalid.id, lower.id]);
});

test("only deliveries first attempted since the given time are redelivered, so a delivery is not retried forever", () => {
  const onTheEdge = delivery("edge", 0);
  const justBefore = delivery("before", -1);
  const oldWithRetry = [delivery("old", -30), delivery("old", 30, "Failed", true)];
  const oldSucceeded = [delivery("done", -30, "OK"), delivery("done", 30, "Failed", true)];
  assert.deepEqual(undelivered([onTheEdge, justBefore, ...oldWithRetry, ...oldSucceeded], SINCE), [onTheEdge.id]);
});

test("the cursor of the next page is read from the Link header", () => {
  const next = '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=v1_12>; rel="next"';
  assert.equal(nextCursor(next), "v1_12");
  assert.equal(nextCursor(`<https://api.github.com/x?cursor=v1_1>; rel="prev", ${next}`), "v1_12");
  assert.equal(nextCursor('<https://api.github.com/x?cursor=v1_1>; rel="prev"'), null);
  assert.equal(nextCursor('<https://api.github.com/x?per_page=100>; rel="next"'), null);
  assert.equal(nextCursor(""), null);
  assert.equal(nextCursor(undefined), null);
});

function pages(...batches: HookDelivery[][]) {
  const cursors: (string | null)[] = [];
  const redelivered: number[] = [];
  const logs: Record<string, unknown>[] = [];
  const api: HookApi = {
    async page(cursor) {
      cursors.push(cursor);
      const index = cursor === null ? 0 : Number(cursor);
      return { deliveries: batches[index] ?? [], next: index + 1 < batches.length ? String(index + 1) : null };
    },
    async redeliver(id) {
      if (id < 0) throw new Error("gone");
      redelivered.push(id);
    },
  };
  return { api, cursors, redelivered, logs, log: (entry: Record<string, unknown>) => logs.push(entry) };
}

test("pages are read until one reaches deliveries older than the given time", async () => {
  const lost = delivery("lost", 50);
  const alsoLost = delivery("also-lost", 5);
  const { api, cursors, redelivered, logs, log } = pages(
    [delivery("fine", 60, "OK"), lost],
    [alsoLost, delivery("old", -1)],
    [delivery("older", -10)],
  );
  const result = { seen: 4, redelivered: [lost.id, alsoLost.id], failed: [] };
  assert.deepEqual(await redeliverFailed(api, SINCE, log), result);
  assert.deepEqual(cursors, [null, "1"]);
  assert.deepEqual(redelivered, [lost.id, alsoLost.id]);
  assert.deepEqual(logs, [{ event: "redelivered", ...result }]);
});

test("every page is read when none is older, and a delivery exactly at the given time does not end the reading", async () => {
  const { api, cursors, log } = pages([delivery("a", 3, "OK")], [delivery("b", 0, "OK")], [delivery("c", 0, "OK")]);
  assert.deepEqual(await redeliverFailed(api, SINCE, log), { seen: 3, redelivered: [], failed: [] });
  assert.deepEqual(cursors, [null, "1", "2"]);
});

test("a redelivery that fails is logged and does not stop the others", async () => {
  const gone = { ...delivery("gone", 1), id: -5 };
  const lost = delivery("lost", 2);
  const { api, logs, log } = pages([gone, lost]);
  const result = { seen: 2, redelivered: [lost.id], failed: [-5] };
  assert.deepEqual(await redeliverFailed(api, SINCE, log), result);
  assert.deepEqual(logs, [
    { event: "redeliver-error", delivery: -5, error: "Error: gone" },
    { event: "redelivered", ...result },
  ]);
});

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

test("deliveries are listed 100 at a time as the App, following the cursor", () =>
  withFakes(async ({ github }) => {
    for (let n = 0; n < 101; n++) github.addHookDelivery({ guid: `g${n}`, delivered_at: at(n), status: "Failed" });
    const api = await hookApi(42, privateKey, "https://api.github.com");
    const first = await api.page(null);
    assert.equal(first.deliveries.length, 100);
    assert.deepEqual(first.deliveries[0], {
      id: github.hookDeliveries[100]?.id,
      guid: "g100",
      delivered_at: at(100),
      redelivery: false,
      status: "Failed",
    });
    assert.equal(first.next, `v1_${github.hookDeliveries[1]?.id}`);
    assert.deepEqual(await api.page(first.next), {
      deliveries: [
        { id: github.hookDeliveries[0]?.id, guid: "g0", delivered_at: at(0), redelivery: false, status: "Failed" },
      ],
      next: null,
    });
    assert.deepEqual(
      github.requests.map((request) => `${request.method} ${request.path}`),
      ["GET /app/hook/deliveries?per_page=100", `GET /app/hook/deliveries?per_page=100&cursor=${first.next}`],
    );
    for (const request of github.requests)
      assert.match(String(request.authorization), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/i);
  }));

test("a redelivery asks GitHub for a new attempt of that delivery", () =>
  withFakes(async ({ github }) => {
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed", event: "check_run", action: "rerequested" });
    const api = await hookApi(42, privateKey, "https://api.github.com");
    await api.redeliver(lost.id);
    assert.deepEqual(
      github.requests.map((request) => `${request.method} ${request.path}`),
      [`POST /app/hook/deliveries/${lost.id}/attempts`],
    );
    assert.deepEqual(
      github.hookDeliveries.map(({ guid, redelivery, status, event }) => ({ guid, redelivery, status, event })),
      [
        { guid: "lost", redelivery: false, status: "Failed", event: "check_run" },
        { guid: "lost", redelivery: true, status: "OK", event: "check_run" },
      ],
    );
    await assert.rejects(api.redeliver(1), { status: 404 });
  }));

test("a request that GitHub does not answer in time is given up", () =>
  withFakes(async ({ github }) => {
    const lost = github.addHookDelivery({ guid: "lost", status: "Failed" });
    const hurried = await hookApi(42, privateKey, "https://api.github.com", 20);
    github.stallNext(/^GET \/app\/hook\/deliveries$/, 300);
    await assert.rejects(hurried.page(null), /TimeoutError|aborted/i);
    github.stallNext(/^POST \/app\/hook\/deliveries/, 300);
    await assert.rejects(hurried.redeliver(lost.id), /TimeoutError|aborted/i);

    const patient = await hookApi(42, privateKey, "https://api.github.com");
    github.stallNext(/^GET \/app\/hook\/deliveries$/, 20);
    assert.equal((await patient.page(null)).deliveries.length, 1);
    github.stallNext(/^POST \/app\/hook\/deliveries/, 20);
    await patient.redeliver(lost.id);
  }));
