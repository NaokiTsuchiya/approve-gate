import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHub } from "./github.ts";
import type { Annotation, Outcome } from "./verdict.ts";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

type Route = (call: Call) => Response;

function fakeFetch(routes: Route[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const route = routes.shift();
    if (!route) throw new Error(`unexpected request ${call.method} ${call.url}`);
    return route(call);
  }) as typeof fetch;
  return { impl, calls };
}

const json =
  (value: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(value), { status });
const text =
  (value: string, status = 200) =>
  () =>
    new Response(value, { status });
const client = (routes: Route[]) => {
  const fake = fakeFetch(routes);
  return { github: new GitHub("tok", "o", "r", fake.impl), calls: fake.calls };
};

const outcome = (annotations: number): Outcome => ({
  verdict: "request_changes",
  conclusion: "failure",
  title: "t",
  summary: "s".repeat(70_000),
  annotations: Array.from(
    { length: annotations },
    (_, i): Annotation => ({
      path: "a.ts",
      start_line: i + 1,
      end_line: i + 1,
      annotation_level: "failure",
      title: "x",
      message: "m",
    }),
  ),
});

test("requests carry the token, API version and repository path", async () => {
  const { github, calls } = client([json({ number: 3 })]);
  await github.pull(3);
  assert.equal(calls[0].url, "https://api.github.com/repos/o/r/pulls/3");
  assert.equal(calls[0].headers.authorization, "Bearer tok");
  assert.equal(calls[0].headers["x-github-api-version"], "2022-11-28");
});

test("errors other than 404 are raised with the status and body", async () => {
  const { github } = client([text("boom", 502)]);
  await assert.rejects(github.pull(3), /502 boom/);
});

test("a missing PR is an error", async () => {
  const { github } = client([text("", 404)]);
  await assert.rejects(github.pull(3), /not found/);
});

test("files pages until a short page", async () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}`, additions: 1, deletions: 0 }));
  const { github, calls } = client([json(full), json([{ filename: "last", additions: 0, deletions: 0 }])]);
  assert.equal((await github.files(5)).length, 101);
  assert.match(calls[1].url, /page=2$/);
});

test("fileAt returns raw text, or null when the file is missing", async () => {
  const { github, calls } = client([text("extends: standard\n"), text("", 404)]);
  assert.equal(await github.fileAt(".github/approve-gate.yml", "base sha"), "extends: standard\n");
  assert.equal(calls[0].headers.accept, "application/vnd.github.raw+json");
  assert.match(calls[0].url, /ref=base%20sha$/);
  assert.equal(await github.fileAt(".github/approve-gate.yml", "x"), null);
});

test("hasCheck filters by check name and app", async () => {
  const { github, calls } = client([json({ total_count: 1 }), json({ total_count: 0 })]);
  assert.equal(await github.hasCheck("approve-gate", "abc", 42), true);
  assert.match(calls[0].url, /\/commits\/abc\/check-runs\?check_name=approve-gate&app_id=42/);
  assert.equal(await github.hasCheck("approve-gate", "abc", 42), false);
});

test("startCheck creates an in-progress check run on the head", async () => {
  const { github, calls } = client([json({ id: 77 })]);
  assert.equal(await github.startCheck("approve-gate", "abc"), 77);
  assert.deepEqual(calls[0].body, { name: "approve-gate", head_sha: "abc", status: "in_progress" });
});

test("finishCheck sends annotations in chunks of 50 and completes on the last one", async () => {
  const { github, calls } = client([json({}), json({}), json({})]);
  await github.finishCheck(9, outcome(120));
  const bodies = calls.map((c) => c.body as { status?: string; output: { summary: string; annotations: unknown[] } });
  assert.deepEqual(
    bodies.map((b) => b.output.annotations.length),
    [50, 50, 20],
  );
  assert.deepEqual(
    bodies.map((b) => b.status),
    [undefined, undefined, "completed"],
  );
  assert.equal(bodies[0].output.summary.length, 65_000);
});

test("finishCheck without annotations still completes the check run", async () => {
  const { github, calls } = client([json({})]);
  await github.finishCheck(9, outcome(0));
  assert.equal((calls[0].body as { conclusion: string }).conclusion, "failure");
});

test("findComment only matches our marker posted by our app", async () => {
  const { github } = client([
    json([
      { id: 1, body: "<!-- approve-gate -->", performed_via_github_app: { id: 99 } },
      { id: 2, body: "<!-- approve-gate -->", performed_via_github_app: null },
      { id: 3, body: "<!-- approve-gate -->\nok", performed_via_github_app: { id: 42 } },
    ]),
  ]);
  assert.equal(await github.findComment(1, "<!-- approve-gate -->", 42), 3);
});

test("findComment returns null after the last page", async () => {
  const { github } = client([json([])]);
  assert.equal(await github.findComment(1, "<!-- approve-gate -->", 42), null);
});

test("upsertComment edits an existing comment or creates one", async () => {
  const { github, calls } = client([json({}), json({})]);
  await github.upsertComment(4, 10, "a");
  await github.upsertComment(4, null, "b");
  assert.deepEqual(
    calls.map((c) => [c.method, c.url.replace("https://api.github.com/repos/o/r", "")]),
    [
      ["PATCH", "/issues/comments/10"],
      ["POST", "/issues/4/comments"],
    ],
  );
});
