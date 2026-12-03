import assert from "node:assert/strict";
import { test } from "node:test";
import { type Job, jobFromDelivery, skipReason } from "./delivery.ts";

const common = { installation: { id: 7 }, repository: { name: "infra", owner: { login: "o" } } };
const pullRequest = (number: number) => ({ number, head: { sha: `sha${number}` } });

test("pull_request with metadata becomes a job", () => {
  const body = JSON.stringify({
    Data: { ...common, action: "synchronize", pull_request: pullRequest(12) },
    Metadata: { "x-github-event": "pull_request" },
  });
  assert.deepEqual(jobFromDelivery(body), {
    owner: "o",
    repo: "infra",
    number: 12,
    installationId: 7,
    headSha: "sha12",
    rerun: false,
  });
});

test("raw pull_request payload without metadata is understood", () => {
  const body = JSON.stringify({ ...common, action: "opened", pull_request: pullRequest(3) });
  assert.equal(jobFromDelivery(body)?.number, 3);
});

test("Data given as a JSON string is unwrapped", () => {
  const body = JSON.stringify({
    Data: JSON.stringify({ ...common, action: "reopened", pull_request: pullRequest(4) }),
    Metadata: {},
  });
  assert.equal(jobFromDelivery(body)?.number, 4);
});

test("irrelevant actions are ignored", () => {
  assert.equal(jobFromDelivery(JSON.stringify({ ...common, action: "labeled", pull_request: pullRequest(1) })), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...common, action: "closed", pull_request: pullRequest(1) })), null);
});

test("re-run of our own check run becomes a rerun job; other check runs do not", () => {
  const ours = {
    ...common,
    action: "rerequested",
    check_run: { name: "approve-gate", head_sha: "abc", pull_requests: [{ number: 9 }] },
  };
  const theirs = { ...ours, check_run: { ...ours.check_run, name: "lint" } };
  assert.deepEqual(jobFromDelivery(JSON.stringify(ours)), {
    owner: "o",
    repo: "infra",
    number: 9,
    installationId: 7,
    headSha: "abc",
    rerun: true,
  });
  assert.equal(jobFromDelivery(JSON.stringify(theirs)), null);
});

const job: Job = { owner: "o", repo: "r", number: 1, installationId: 7, headSha: "new", rerun: false };

test("skipReason drops closed PRs, superseded heads and duplicate deliveries", () => {
  assert.equal(skipReason(job, { state: "closed", head: { sha: "new" } }, false), "closed");
  assert.equal(skipReason(job, { state: "open", head: { sha: "newer" } }, false), "superseded");
  assert.equal(skipReason(job, { state: "open", head: { sha: "new" } }, true), "already-reviewed");
  assert.equal(skipReason(job, { state: "open", head: { sha: "new" } }, false), null);
});

test("an explicit re-run reviews again even if a check exists", () => {
  assert.equal(skipReason({ ...job, rerun: true }, { state: "open", head: { sha: "new" } }, true), null);
});

test("a pull_request delivery without an action is ignored", () => {
  assert.equal(jobFromDelivery(JSON.stringify({ ...common, pull_request: pullRequest(1) })), null);
});

test("a check_run event without a check_run body is ignored", () => {
  const body = JSON.stringify({
    Data: { ...common, action: "rerequested" },
    Metadata: { "x-github-event": "check_run" },
  });
  assert.equal(jobFromDelivery(body), null);
});
