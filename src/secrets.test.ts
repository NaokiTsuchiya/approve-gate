import assert from "node:assert/strict";
import { test } from "node:test";
import { secretStore } from "./secrets.ts";

function setup(values: Record<string, (string | Error)[]>) {
  const asked: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const withSecret = secretStore(
    async (name) => {
      asked.push(name);
      const queue = values[name] ?? [];
      const value = queue.length > 1 ? queue.shift() : queue[0];
      if (value === undefined || value instanceof Error) throw value ?? new Error(`no ${name}`);
      return value;
    },
    (entry) => logs.push(entry),
  );
  return { withSecret, asked, logs };
}

const rejected = (status: unknown) => Object.assign(new Error(`status ${String(status)}`), { status });

test("a secret is read once and kept for later uses", async () => {
  const { withSecret, asked, logs } = setup({ a: ["one", "two"], b: ["other"] });
  assert.equal(await withSecret("a", async (secret) => `${secret}!`), "one!");
  assert.equal(await withSecret("a", async (secret) => secret), "one");
  assert.equal(await withSecret("b", async (secret) => secret), "other");
  assert.deepEqual(asked, ["a", "b"]);
  assert.deepEqual(logs, []);
});

test("a read that fails is not kept, so the next use reads again", async () => {
  const { withSecret, asked } = setup({ a: [new Error("ssm down"), "one"] });
  await assert.rejects(
    withSecret("a", async () => assert.fail("not used")),
    /ssm down/,
  );
  assert.equal(await withSecret("a", async (secret) => secret), "one");
  assert.deepEqual(asked, ["a", "a"]);
});

test("a 401 reads the secret again and retries once with the new value, which is then kept", async () => {
  const { withSecret, asked, logs } = setup({ a: ["old", "new"] });
  const used: string[] = [];
  const use = async (secret: string) => {
    used.push(secret);
    if (secret === "old") throw rejected(401);
    return secret.toUpperCase();
  };
  assert.equal(await withSecret("a", use), "NEW");
  assert.deepEqual(used, ["old", "new"]);
  assert.deepEqual(logs, [{ event: "secret-reloaded", parameter: "a" }]);
  assert.equal(await withSecret("a", use), "NEW");
  assert.deepEqual(asked, ["a", "a"]);
});

test("a 401 with the new value is not retried again", async () => {
  const { withSecret, asked } = setup({ a: ["old", "new", "newer"] });
  const used: string[] = [];
  await assert.rejects(
    withSecret("a", async (secret) => {
      used.push(secret);
      throw rejected(401);
    }),
    /status 401/,
  );
  assert.deepEqual(used, ["old", "new"]);
  assert.deepEqual(asked, ["a", "a"]);
});

test("a 401 with a secret that has not changed is raised as it is", async () => {
  const { withSecret, asked, logs } = setup({ a: ["same"] });
  let uses = 0;
  await assert.rejects(
    withSecret("a", async () => {
      uses++;
      throw rejected(401);
    }),
    /status 401/,
  );
  assert.equal(uses, 1);
  assert.deepEqual(asked, ["a", "a"]);
  assert.deepEqual(logs, []);
});

test("a failed read after a 401 is raised, and the next use reads again", async () => {
  const { withSecret, asked } = setup({ a: ["old", new Error("ssm down"), "new"] });
  await assert.rejects(
    withSecret("a", async () => {
      throw rejected(401);
    }),
    /ssm down/,
  );
  assert.equal(await withSecret("a", async (secret) => secret), "new");
  assert.deepEqual(asked, ["a", "a", "a"]);
});

test("other failures do not read the secret again, whatever was thrown", async () => {
  const { withSecret, asked } = setup({ a: ["old", "new"] });
  for (const thrown of [rejected(403), rejected(500), rejected("401"), new Error("plain"), "text", null, undefined]) {
    await assert.rejects(
      withSecret("a", async () => {
        throw thrown;
      }),
      (error) => error === thrown,
    );
  }
  assert.deepEqual(asked, ["a"]);
});
