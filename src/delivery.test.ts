import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CheckRun,
  checkIds,
  inheritable,
  type Job,
  jobFromDelivery,
  judgedId,
  latestCheck,
  mergedFromDelivery,
  mergeGroupFromDelivery,
  movedSince,
  ownerFromDelivery,
  rerequestWithoutPull,
  resumableCheck,
  skipReason,
  withWorkflows,
} from "./delivery.ts";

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
    rerun: true,
    carryFrom: ["sha12"],
  });
});

test("a push and a reopen judge again, carrying over from the same commit first and then the one replaced", () => {
  const delivery = (action: string, before?: string) => {
    const job = jobFromDelivery(JSON.stringify({ ...common, action, pull_request: pullRequest(12), before }));
    return [job?.rerun, job?.carryFrom];
  };
  assert.deepEqual(delivery("synchronize", "old"), [true, ["sha12", "old"]]);
  assert.deepEqual(delivery("synchronize"), [true, ["sha12"]]);
  assert.deepEqual(delivery("reopened", "old"), [true, ["sha12"]]);
  assert.deepEqual(delivery("opened", "old"), [false, []]);
  assert.deepEqual(delivery("ready_for_review", "old"), [false, []]);
  assert.deepEqual(delivery("converted_to_draft", "old"), [true, []]);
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
    carryFrom: [],
  });
  assert.equal(jobFromDelivery(JSON.stringify(theirs)), null);
});

const job: Job = { owner: "o", repo: "r", number: 1, installationId: 7, headSha: "new", rerun: false, carryFrom: [] };

const open = { number: 1, state: "open", head: { sha: "new" }, base: { ref: "main" } };
const run = (external_id: string | null, status = "completed", id = 5): CheckRun => ({ id, status, external_id });

test("skipReason drops closed PRs, superseded heads and duplicate deliveries", () => {
  const judged = run("judged:1:main");
  assert.equal(skipReason(job, { ...open, state: "closed" }, null), "closed");
  assert.equal(skipReason(job, { ...open, head: { sha: "newer" } }, null), "superseded");
  assert.equal(skipReason(job, open, judged), "already-reviewed");
  assert.equal(skipReason(job, open, null), null);
});

test("only a check judged for this PR and base counts as already reviewed", () => {
  assert.equal(skipReason(job, open, run("started:1:main")), null);
  assert.equal(skipReason(job, open, run("judged:2:main")), null);
  assert.equal(skipReason(job, open, run("judged:1:release")), null);
  assert.equal(skipReason(job, open, run(null)), null);
  assert.equal(skipReason(job, { ...open, base: { ref: "release" } }, run("judged:1:release")), "already-reviewed");
});

test("a judged check counts as reviewed with or without the fingerprint of what was judged", () => {
  assert.equal(judgedId({ number: 1, base: { ref: "main" } }, null), "judged:1:main");
  assert.equal(judgedId({ number: 1, base: { ref: "main" } }, "abc"), "judged:1:main:abc");
  assert.equal(skipReason(job, open, run("judged:1:main:abc")), "already-reviewed");
  assert.equal(skipReason(job, open, run("judged:1:mainline")), null);
  assert.equal(skipReason(job, open, run("judged:12:main:abc")), null);
  assert.equal(skipReason(job, open, run("x-judged:1:main:abc")), null);
});

test("a verdict is carried over only from the latest check judged for this PR and base on the same fingerprint", () => {
  const pr = { number: 1, base: { ref: "main" } };
  const done = (
    id: number,
    external_id: string,
    conclusion: string | null,
    summary: string | null = "s",
  ): CheckRun => ({
    id,
    status: "completed",
    external_id,
    conclusion,
    summary,
  });
  assert.equal(inheritable([], pr, "abc"), null);
  assert.deepEqual(inheritable([done(1, "judged:1:main:abc", "success")], pr, "abc"), {
    conclusion: "success",
    summary: "s",
  });
  assert.deepEqual(inheritable([done(1, "judged:1:main:abc", "action_required", null)], pr, "abc"), {
    conclusion: "action_required",
    summary: "",
  });
  assert.equal(inheritable([done(1, "judged:1:main:abc", "neutral")], pr, "abc"), null);
  assert.equal(inheritable([done(1, "judged:1:main:abc", null)], pr, "abc"), null);
  assert.equal(inheritable([{ id: 1, status: "in_progress", external_id: "judged:1:main:abc" }], pr, "abc"), null);
  assert.equal(inheritable([done(1, "judged:1:main:other", "success")], pr, "abc"), null);
  assert.equal(inheritable([done(1, "judged:1:main", "success")], pr, "abc"), null);
  assert.equal(inheritable([done(1, "judged:2:main:abc", "success")], pr, "abc"), null);
  assert.equal(inheritable([done(1, "judged:1:release:abc", "success")], pr, "abc"), null);
  assert.deepEqual(
    inheritable(
      [done(1, "judged:1:main:abc", "success", "old"), done(3, "judged:1:main:abc", "action_required", "new")],
      pr,
      "abc",
    ),
    { conclusion: "action_required", summary: "new" },
  );
  assert.equal(
    inheritable([done(1, "judged:1:main:abc", "success"), done(3, "judged:1:main:abc", "neutral")], pr, "abc"),
    null,
  );
  assert.deepEqual(
    inheritable(
      [done(1, "judged:1:main:abc", "success", "kept"), done(3, "judged:1:main:other", "neutral")],
      pr,
      "abc",
    ),
    { conclusion: "success", summary: "kept" },
  );
});

test("an explicit re-run reviews again even if a check exists", () => {
  assert.equal(skipReason({ ...job, rerun: true }, open, run("judged:1:main")), null);
});

test("check ids name the PR and its base branch", () => {
  assert.deepEqual(checkIds({ number: 12, base: { ref: "release/1" } }), {
    started: "started:12:release/1",
    judged: "judged:12:release/1",
  });
});

test("the latest check run is the one with the highest id", () => {
  assert.equal(latestCheck([]), null);
  assert.equal(latestCheck([run(null, "completed", 3), run(null, "completed", 9), run(null, "completed", 4)])?.id, 9);
  assert.equal(latestCheck([run(null, "completed", 9), run(null, "completed", 3)])?.id, 9);
  assert.equal(latestCheck([run("first", "completed", 9), run("second", "completed", 9)])?.external_id, "second");
});

test("a check left running for this PR and base is picked up again", () => {
  assert.equal(resumableCheck(open, run("started:1:main", "in_progress", 8)), 8);
  assert.equal(resumableCheck(open, run("started:1:main", "queued", 8)), 8);
  assert.equal(resumableCheck(open, run("started:1:main", "completed", 8)), null);
  assert.equal(resumableCheck(open, run("started:2:main", "in_progress", 8)), null);
  assert.equal(resumableCheck(open, run("judged:1:main", "in_progress", 8)), null);
  assert.equal(resumableCheck(open, null), null);
});

test("re-run of every check asks for the same job as a re-run of our own check run", () => {
  const suite = { ...common, action: "rerequested", check_suite: { head_sha: "abc", pull_requests: [{ number: 9 }] } };
  const expected = {
    owner: "o",
    repo: "infra",
    number: 9,
    installationId: 7,
    headSha: "abc",
    rerun: true,
    carryFrom: [],
  };
  assert.deepEqual(jobFromDelivery(JSON.stringify(suite)), expected);
  assert.deepEqual(
    jobFromDelivery(JSON.stringify({ Data: suite, Metadata: { "x-github-event": "check_suite" } })),
    expected,
  );
  assert.equal(rerequestWithoutPull(JSON.stringify(suite)), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...suite, action: "requested" })), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...suite, action: "completed" })), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...suite, check_suite: { pull_requests: [{ number: 9 }] } })), null);
  assert.equal(jobFromDelivery(JSON.stringify({ ...suite, installation: undefined })), null);
  assert.equal(
    jobFromDelivery(JSON.stringify({ ...common, action: "rerequested", check_run: suite.check_suite })),
    null,
  );
});

test("a re-run that names no pull request, as GitHub sends for a fork, is kept to be looked up by its commit", () => {
  const expected = { owner: "o", repo: "infra", installationId: 7, headSha: "abc", rerun: true, carryFrom: [] };
  const run = {
    ...common,
    action: "rerequested",
    check_run: { name: "approve-gate", head_sha: "abc", pull_requests: [] },
  };
  const suite = { ...common, action: "rerequested", check_suite: { head_sha: "abc", pull_requests: [] } };
  for (const payload of [run, suite]) {
    assert.equal(jobFromDelivery(JSON.stringify(payload)), null);
    assert.deepEqual(rerequestWithoutPull(JSON.stringify(payload)), expected);
  }
  assert.deepEqual(
    rerequestWithoutPull(JSON.stringify({ Data: suite, Metadata: { "x-github-event": "check_suite" } })),
    expected,
  );
});

test("only a re-run without pull requests is looked up by its commit", () => {
  const check = (pulls: unknown, name = "approve-gate") => ({
    ...common,
    action: "rerequested",
    check_run: { name, head_sha: "abc", pull_requests: pulls },
  });
  for (const payload of [
    check([{ number: 1 }]),
    check([{ number: "1" }]),
    check([{}]),
    check(undefined),
    check({}),
    check([], "lint"),
    { ...check([]), action: "created" },
    { ...common, action: "opened", pull_request: pullRequest(1) },
    {
      ...common,
      action: "completed",
      workflow_run: { event: "pull_request", path: ".github/workflows/ci.yml", head_sha: "abc", pull_requests: [] },
    },
    { ...common, action: "checks_requested", merge_group: { head_sha: "abc" } },
  ]) {
    assert.equal(rerequestWithoutPull(JSON.stringify(payload)), null, JSON.stringify(payload));
  }
  assert.equal(jobFromDelivery(JSON.stringify(check([{ number: "1" }]))), null);
  assert.equal(jobFromDelivery(JSON.stringify(check([{}]))), null);
});

test("a merge group that asks for checks is read with its commit", () => {
  const group = { ...common, action: "checks_requested", merge_group: { head_sha: "queue", base_sha: "main" } };
  const expected = { owner: "o", repo: "infra", installationId: 7, headSha: "queue" };
  assert.deepEqual(mergeGroupFromDelivery(JSON.stringify(group)), expected);
  assert.deepEqual(
    mergeGroupFromDelivery(JSON.stringify({ Data: group, Metadata: { "x-github-event": "merge_group" } })),
    expected,
  );
  assert.equal(jobFromDelivery(JSON.stringify(group)), null);
  for (const payload of [
    { ...group, action: "destroyed" },
    { ...group, merge_group: {} },
    { ...group, installation: undefined },
    { ...group, repository: { name: "infra" } },
    { ...common, action: "checks_requested", pull_request: pullRequest(1) },
    { Data: group, Metadata: { "x-github-event": "pull_request" } },
  ]) {
    assert.equal(mergeGroupFromDelivery(JSON.stringify(payload)), null, JSON.stringify(payload));
  }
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

test("the event header decides how the payload is read", () => {
  const pr = { ...common, action: "ready_for_review", pull_request: pullRequest(5) };
  const wrap = (event: unknown) => JSON.stringify({ Data: pr, Metadata: { "x-github-event": event } });
  assert.equal(jobFromDelivery(wrap("pull_request"))?.number, 5);
  assert.equal(jobFromDelivery(wrap("check_run")), null);
  assert.equal(jobFromDelivery(wrap("push")), null);
  assert.equal(jobFromDelivery(JSON.stringify({ Data: pr, Metadata: "pull_request" }))?.number, 5);
  assert.equal(jobFromDelivery(JSON.stringify({ Data: pr }))?.number, 5);
});

test("without a header, a payload with a check_run is a check_run event", () => {
  const both = {
    ...common,
    action: "rerequested",
    pull_request: pullRequest(1),
    check_run: { name: "approve-gate", head_sha: "abc", pull_requests: [{ number: 2 }, { number: 3 }] },
  };
  assert.deepEqual(jobFromDelivery(JSON.stringify(both)), {
    owner: "o",
    repo: "infra",
    number: 2,
    installationId: 7,
    headSha: "abc",
    rerun: true,
    carryFrom: [],
  });
  assert.equal(jobFromDelivery(JSON.stringify({ ...both, action: "opened" })), null);
});

test("deliveries missing the installation, owner, repository or PR number are ignored", () => {
  const pr = { action: "opened", pull_request: pullRequest(1) };
  const repository = common.repository;
  for (const payload of [
    { ...pr, repository },
    { ...pr, repository, installation: { id: "7" } },
    { ...pr, installation: { id: 7 } },
    { ...pr, installation: { id: 7 }, repository: { name: "r" } },
    { ...pr, installation: { id: 7 }, repository: { owner: { login: "o" } } },
    { ...common, action: "opened", pull_request: { number: "1", head: { sha: "s" } } },
    { ...common, action: "opened", pull_request: { number: 1 } },
    { ...common, action: "rerequested", check_run: { name: "approve-gate", head_sha: "s", pull_requests: [] } },
    { ...common, action: "rerequested", check_run: { name: "approve-gate", pull_requests: [{ number: 1 }] } },
    {
      ...common,
      action: "requested",
      check_run: { name: "approve-gate", head_sha: "s", pull_requests: [{ number: 1 }] },
    },
  ]) {
    assert.equal(jobFromDelivery(JSON.stringify(payload)), null, JSON.stringify(payload));
  }
});

test("payloads that are not objects are ignored", () => {
  for (const body of ["null", "1", '"x"', "[]", '{"Data": null}', '{"Data": "[]"}', "{}"]) {
    assert.equal(jobFromDelivery(body), null, body);
  }
  assert.throws(() => jobFromDelivery("{"), SyntaxError);
});

test("approve-gate labels and conversion to draft re-evaluate the same commit; other labels are ignored", () => {
  const delivery = (action: string, label?: string) =>
    jobFromDelivery(
      JSON.stringify({ ...common, action, pull_request: pullRequest(5), ...(label ? { label: { name: label } } : {}) }),
    );
  for (const action of ["labeled", "unlabeled"]) {
    assert.deepEqual(delivery(action, "approve-gate/human"), {
      owner: "o",
      repo: "infra",
      number: 5,
      installationId: 7,
      headSha: "sha5",
      rerun: true,
      carryFrom: [],
    });
    assert.equal(delivery(action, "bug"), null);
    assert.equal(delivery(action, "my approve-gate"), null);
    assert.equal(delivery(action), null);
  }
  assert.equal(delivery("converted_to_draft")?.rerun, true);
  for (const action of ["opened", "ready_for_review"])
    assert.equal(delivery(action, "approve-gate/human")?.rerun, false);
});

test("changing the base branch re-evaluates the same commit; other edits are ignored", () => {
  const edited = (changes?: unknown) =>
    jobFromDelivery(JSON.stringify({ ...common, action: "edited", pull_request: pullRequest(5), changes }));
  assert.deepEqual(edited({ base: { ref: { from: "feature" }, sha: { from: "abc" } } }), {
    owner: "o",
    repo: "infra",
    number: 5,
    installationId: 7,
    headSha: "sha5",
    rerun: true,
    carryFrom: [],
  });
  assert.equal(edited({ title: { from: "old" } }), null);
  assert.equal(edited({}), null);
  assert.equal(edited(), null);
});

test("a merged PR is read with the PR its body says it reverts", () => {
  const merged = (body: string | null, extra: Record<string, unknown> = {}) =>
    mergedFromDelivery(
      JSON.stringify({
        Data: {
          ...common,
          action: "closed",
          pull_request: { number: 8, merged: true, merge_commit_sha: "m8", body, ...extra },
        },
        Metadata: { "x-github-event": "pull_request" },
      }),
    );
  assert.deepEqual(merged("Reverts o/infra#5"), {
    repository: "o/infra",
    number: 8,
    mergeCommitSha: "m8",
    revertOf: 5,
  });
  assert.equal(merged("理由\n\nReverts o/infra#12  \n")?.revertOf, 12);
  assert.equal(merged("Reverts other/repo#5")?.revertOf, null);
  assert.equal(merged("see Reverts o/infra#5")?.revertOf, null);
  assert.equal(merged("Reverts o/infra#5 and more")?.revertOf, null);
  assert.equal(merged("Reverts o/infra#")?.revertOf, null);
  assert.equal(merged(null)?.revertOf, null);
  assert.equal(merged("Reverts o/infra#5", { merged: false }), null);
});

test("only closed pull_request deliveries can be merges", () => {
  const closed = {
    ...common,
    action: "closed",
    pull_request: { number: 8, merged: true, merge_commit_sha: "m", body: null },
  };
  assert.equal(mergedFromDelivery(JSON.stringify(closed))?.number, 8);
  assert.equal(mergedFromDelivery(JSON.stringify({ ...closed, action: "opened" })), null);
  assert.equal(mergedFromDelivery(JSON.stringify({ Data: closed, Metadata: { "x-github-event": "check_run" } })), null);
  assert.equal(jobFromDelivery(JSON.stringify(closed)), null);
});

test("a PR that changed while it was being judged is reported with what moved", () => {
  const judged = { state: "open", head: { sha: "h1" }, base: { ref: "main" } };
  assert.equal(movedSince(judged, judged), null);
  assert.equal(movedSince(judged, { ...judged, head: { sha: "h2" } }), "head");
  assert.equal(movedSince(judged, { ...judged, base: { ref: "release" } }), "base");
  assert.equal(movedSince(judged, { ...judged, state: "closed" }), "closed");
  assert.equal(movedSince(judged, { state: "closed", head: { sha: "h2" }, base: { ref: "release" } }), "closed");
  assert.equal(movedSince(judged, { state: "open", head: { sha: "h2" }, base: { ref: "release" } }), "head");
});

const finishedCi = (run: object = {}, action = "completed") =>
  jobFromDelivery(
    JSON.stringify({
      ...common,
      action,
      workflow_run: {
        event: "pull_request",
        path: "ci.yml",
        head_sha: "sha12",
        pull_requests: [{ number: 12 }],
        ...run,
      },
    }),
  );

test("the end of a pull_request workflow is a job for its PR", () => {
  assert.deepEqual(finishedCi(), {
    owner: "o",
    repo: common.repository.name,
    number: 12,
    installationId: common.installation.id,
    headSha: "sha12",
    rerun: true,
    carryFrom: ["sha12"],
    workflow: "ci.yml",
  });
  assert.equal(finishedCi({}, "requested"), null);
  assert.equal(finishedCi({ event: "push" }), null);
  assert.equal(finishedCi({ pull_requests: [] }), null);
});

test("the end of a workflow matters only to a waiting check or a verdict that used that workflow", () => {
  const pr = { number: 12, state: "open", head: { sha: "sha12" }, base: { ref: "main" } };
  const ended = finishedCi();
  assert.ok(ended);
  const reason = (external_id: string | null, status = "completed") =>
    skipReason(ended, pr, { id: 1, status, external_id });
  const used = withWorkflows("f".repeat(32), ["other.yml", "ci.yml"]);
  assert.match(used, /^f{32}\.[0-9a-f]{8}\.[0-9a-f]{8}$/);
  assert.equal(withWorkflows("f", []), "f");
  assert.equal(reason(`judged:12:main:${used}`), null);
  assert.equal(reason("started:12:main", "in_progress"), null);
  assert.equal(skipReason(ended, pr, null), "ci-unused");
  assert.equal(reason("started:12:main"), "ci-unused");
  assert.equal(reason("judged:12:main"), "ci-unused");
  assert.equal(reason(`judged:12:main:${withWorkflows("f", ["other.yml"])}`), "ci-unused");
  assert.equal(reason(`judged:12:other:${used}`), "ci-unused");
  const lookalike = withWorkflows("release", ["ci.yml"]);
  const base = { ...pr, base: { ref: `${lookalike}.x` } };
  const unrelated = { id: 1, status: "completed", external_id: `judged:12:${lookalike}.x:f` };
  assert.equal(skipReason(ended, base, unrelated), "ci-unused");
  assert.equal(skipReason({ ...ended, headSha: "old" }, pr, null), "superseded");
});

test("the owner of the repository is read from any delivery that has one", () => {
  const merged = { ...common, action: "closed", pull_request: { number: 8, merged: true } };
  assert.equal(ownerFromDelivery(JSON.stringify(merged)), "o");
  assert.equal(ownerFromDelivery(JSON.stringify({ Data: JSON.stringify(merged), Metadata: {} })), "o");
  assert.equal(ownerFromDelivery(JSON.stringify({ action: "labeled" })), null);
  assert.equal(ownerFromDelivery(JSON.stringify({ repository: { name: "infra", owner: {} } })), null);
  assert.equal(ownerFromDelivery("[]"), null);
});
