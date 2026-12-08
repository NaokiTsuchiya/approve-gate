import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrorCode, OpenFeature } from "@openfeature/server-sdk";
import { APPCONFIG_AGENT_URL, withFakes } from "../fakes/msw.ts";
import { AppConfigAgentProvider, type FlagSource, flagClient, readSwitch } from "./flags.ts";

const source: FlagSource = {
  agentUrl: APPCONFIG_AGENT_URL,
  application: "approve-gate",
  environment: "prod",
  profile: "flags",
};
const client = flagClient(source);

test("the switch follows the stop and observe flags, and stop wins", () =>
  withFakes(async ({ appConfig }) => {
    const cases: [unknown, string][] = [
      [{ stop_gate: { enabled: false }, observe_all: { enabled: false } }, "on"],
      [{ stop_gate: { enabled: true }, observe_all: { enabled: false } }, "off"],
      [{ stop_gate: { enabled: false }, observe_all: { enabled: true, _variant: "x" } }, "observe"],
      [{ stop_gate: { enabled: true }, observe_all: { enabled: true } }, "off"],
      [{ other: { enabled: true } }, "on"],
      [{}, "on"],
    ];
    for (const [flags, expected] of cases) {
      appConfig.set("approve-gate", "prod", "flags", flags);
      assert.equal(await readSwitch(client, "o/r"), expected, JSON.stringify(flags));
    }
    assert.equal(appConfig.requests[0], "/applications/approve-gate/environments/prod/configurations/flags");
    assert.equal(appConfig.contexts[0], "repository=o/r");
  }));

test("a configuration that cannot be read or has the wrong shape is an error, not an open gate", () =>
  withFakes(async ({ appConfig }) => {
    await assert.rejects(
      readSwitch(client, "o/r"),
      (error: Error) =>
        error.message === 'feature flag stop_gate を読めない: AppConfig を読めない: 404 {"Message":"not found"}',
    );
    appConfig.set("approve-gate", "prod", "flags", { stop_gate: { enabled: "yes" } });
    await assert.rejects(readSwitch(client, "o/r"), /AppConfig の feature flag の形が違う: .*stop_gate\.enabled/s);
    appConfig.set("approve-gate", "prod", "flags", { observe_all: true });
    await assert.rejects(readSwitch(client, "o/r"), /^Error: feature flag stop_gate を読めない: .*形が違う/s);
    appConfig.set("approve-gate", "prod", "flags", "not json");
    await assert.rejects(readSwitch(client, "o/r"), /形が違う/);
  }));

test("the provider reports variants, missing flags and wrong types through OpenFeature", () =>
  withFakes(async ({ appConfig }) => {
    appConfig.set("approve-gate", "prod", "flags", {
      targeted: { enabled: true, _variant: "beta" },
      plain: { enabled: false, extra: 1 },
    });
    const targeted = await client.getBooleanDetails("targeted", false);
    assert.deepEqual([targeted.value, targeted.variant, targeted.reason], [true, "beta", "TARGETING_MATCH"]);
    const plain = await client.getBooleanDetails("plain", true);
    assert.deepEqual(
      [plain.value, plain.variant, plain.reason, plain.errorCode],
      [false, undefined, "STATIC", undefined],
    );
    const missing = await client.getBooleanDetails("missing", true);
    assert.deepEqual(
      [missing.value, missing.errorCode, missing.errorMessage],
      [true, ErrorCode.FLAG_NOT_FOUND, "missing というフラグはない"],
    );
    for (const details of [
      await client.getStringDetails("plain", "d"),
      await client.getNumberDetails("plain", 1),
      await client.getObjectDetails("plain", {}),
    ]) {
      assert.equal(details.errorCode, ErrorCode.TYPE_MISMATCH);
      assert.equal(details.errorMessage, "plain: AppConfig の feature flag は真偽値で読む");
    }
  }));

test("only simple context values are sent, one Context header each", () =>
  withFakes(async ({ appConfig }) => {
    appConfig.set("approve-gate", "prod", "flags", {});
    await client.getBooleanDetails("x", false, {
      repository: "o/r.x-y_z",
      user_email: "a@b.c",
      "bad-key": "v",
      spaced: "a b",
      comma: "a,b",
      number: 1,
    });
    assert.deepEqual(appConfig.contexts, ["repository=o/r.x-y_z, user_email=a@b.c"]);
    await client.getBooleanDetails("x", false);
    assert.equal(appConfig.contexts[1], null);
  }));

test("names are escaped in the agent's path, and each source gets its own client", () =>
  withFakes(async ({ appConfig }) => {
    appConfig.set("a%2Fb", "e", "p", { stop_gate: { enabled: true } });
    const other = flagClient({ ...source, application: "a/b", environment: "e", profile: "p" });
    assert.equal(await readSwitch(other, "o/r"), "off");
    assert.equal(await readSwitch(client, "o/r").catch(() => "error"), "error");
    assert.equal(OpenFeature.getProviderMetadata("approve-gate:approve-gate/prod/flags").name, "aws-appconfig-agent");
  }));

test("a slow agent times out instead of holding the job", (t) =>
  withFakes(async () => {
    const original = AbortSignal.timeout;
    const timeouts: number[] = [];
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      timeouts.push(ms);
      return original.call(AbortSignal, ms);
    });
    await new AppConfigAgentProvider(source).resolveBooleanEvaluation("x", false, {}).catch(() => undefined);
    assert.deepEqual(timeouts, [3000]);
  }));

test("the provider runs on the server", () => {
  const provider = new AppConfigAgentProvider(source);
  assert.deepEqual([provider.metadata, provider.runsOn], [{ name: "aws-appconfig-agent" }, "server"]);
});
