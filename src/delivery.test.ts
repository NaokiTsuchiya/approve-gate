import { test } from "node:test";
import assert from "node:assert/strict";
import { jobFromDelivery } from "./delivery.ts";

const common = { installation: { id: 7 }, repository: { name: "infra", owner: { login: "o" } } };

test("pull_request with metadata becomes a job", () => {
  const body = JSON.stringify({
    Data: { ...common, action: "synchronize", pull_request: { number: 12 } },
    Metadata: { "x-github-event": "pull_request" },
  });
  assert.deepEqual(jobFromDelivery(body), { owner: "o", repo: "infra", number: 12, installationId: 7 });
});

test("raw pull_request payload without metadata is understood", () => {
  const body = JSON.stringify({ ...common, action: "opened", pull_request: { number: 3 } });
  assert.equal(jobFromDelivery(body)?.number, 3);
});

test("Data given as a JSON string is unwrapped", () => {
  const body = JSON.stringify({ Data: JSON.stringify({ ...common, action: "reopened", pull_request: { number: 4 } }), Metadata: {} });
  assert.equal(jobFromDelivery(body)?.number, 4);
});

test("irrelevant actions are ignored", () => {
  assert.equal(jobFromDelivery(JSON.stringify({ ...common, action: "labeled", pull_request: { number: 1 } })), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...common, action: "closed", pull_request: { number: 1 } })), null);
});

test("re-run of our own check run becomes a job; other check runs do not", () => {
  const ours = { ...common, action: "rerequested", check_run: { name: "approve-gate", pull_requests: [{ number: 9 }] } };
  const theirs = { ...ours, check_run: { ...ours.check_run, name: "lint" } };
  assert.equal(jobFromDelivery(JSON.stringify(ours))?.number, 9);
  assert.equal(jobFromDelivery(JSON.stringify(theirs)), null);
});
