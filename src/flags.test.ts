import assert from "node:assert/strict";
import { test } from "node:test";
import { APPCONFIG_AGENT_URL, withFakes } from "../fakes/msw.ts";
import { type FlagSource, readSwitch } from "./flags.ts";

const source: FlagSource = {
  agentUrl: APPCONFIG_AGENT_URL,
  application: "approve-gate",
  environment: "prod",
  profile: "flags",
};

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
      assert.equal(await readSwitch(source), expected, JSON.stringify(flags));
    }
    assert.equal(appConfig.requests[0], "/applications/approve-gate/environments/prod/configurations/flags");
  }));

test("names are escaped in the agent's path", () =>
  withFakes(async ({ appConfig }) => {
    appConfig.set("a%2Fb", "e", "p", {});
    assert.equal(await readSwitch({ ...source, application: "a/b", environment: "e", profile: "p" }), "on");
  }));

test("a configuration that cannot be read or has the wrong shape is an error", () =>
  withFakes(async ({ appConfig }) => {
    await assert.rejects(
      readSwitch(source),
      /^Error: AppConfig の feature flag を読めない: 404 \{"Message":"not found"\}$/,
    );
    appConfig.set("approve-gate", "prod", "flags", { stop_gate: { enabled: "yes" } });
    await assert.rejects(readSwitch(source), /^Error: AppConfig の feature flag の形が違う: .*stop_gate\.enabled/s);
    appConfig.set("approve-gate", "prod", "flags", { stop_gate: true });
    await assert.rejects(readSwitch(source), /形が違う/);
    appConfig.set("approve-gate", "prod", "flags", "not json", 200);
    await assert.rejects(readSwitch(source), /JSON/);
  }));

test("a slow agent times out instead of holding the job", (t) =>
  withFakes(async () => {
    const original = AbortSignal.timeout;
    const timeouts: number[] = [];
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      timeouts.push(ms);
      return original.call(AbortSignal, ms);
    });
    await assert.rejects(readSwitch(source));
    assert.deepEqual(timeouts, [3000]);
  }));
