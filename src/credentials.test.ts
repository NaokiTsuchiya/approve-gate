import assert from "node:assert/strict";
import { createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import type { SignCommand } from "@aws-sdk/client-kms";
import type { GetWebIdentityTokenCommand } from "@aws-sdk/client-sts";
import { ANTHROPIC_PROXY_URL, withFakes } from "../fakes/msw.ts";
import { federated, kmsJwt, type Signer, type TokenIssuer } from "./credentials.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function signer(signature?: Uint8Array) {
  const inputs: SignCommand["input"][] = [];
  const kms: Signer = {
    async send(command) {
      inputs.push(command.input);
      const signed = createSign("RSA-SHA256")
        .update(command.input.Message as Uint8Array)
        .sign(privateKey);
      return { Signature: signature ?? new Uint8Array(signed) };
    },
  };
  return { kms, inputs };
}

const decode = (part: string | undefined) => JSON.parse(Buffer.from(String(part), "base64url").toString());

test("the App JWT is signed by the KMS key and says who issued it, from when and until when", async () => {
  const { kms, inputs } = signer();
  const now = Date.parse("2026-01-01T00:00:00.999Z");
  const { jwt, expiresAt } = await kmsJwt(kms, "alias/gate", () => now)(42);
  const [header, claims, signature] = jwt.split(".");
  assert.equal(jwt.split(".").length, 3);
  assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
  const issuedAt = Date.parse("2026-01-01T00:00:00Z") / 1000 - 30;
  assert.deepEqual(decode(claims), { iat: issuedAt, exp: issuedAt + 600, iss: 42 });
  assert.equal(expiresAt, "2026-01-01T00:09:30.000Z");
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, String(signature), "base64url"));
  assert.doesNotMatch(jwt, /[+/=]/);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.KeyId, "alias/gate");
  assert.equal(inputs[0]?.MessageType, "RAW");
  assert.equal(inputs[0]?.SigningAlgorithm, "RSASSA_PKCS1_V1_5_SHA_256");
  assert.equal(Buffer.from(inputs[0]?.Message as Uint8Array).toString(), `${header}.${claims}`);
});

test("the App JWT follows the clock difference GitHub reported, and a client id as issuer", async () => {
  const { kms } = signer();
  const now = Date.parse("2026-01-01T00:00:00Z");
  const { jwt, expiresAt } = await kmsJwt(kms, "k", () => now)("Iv1.abc", 120);
  const issuedAt = now / 1000 - 30 + 120;
  assert.deepEqual(decode(jwt.split(".")[1]), { iat: issuedAt, exp: issuedAt + 600, iss: "Iv1.abc" });
  assert.equal(expiresAt, "2026-01-01T00:11:30.000Z");
});

test("a KMS answer without a signature is an error, not an unsigned JWT", async () => {
  const kms: Signer = { send: async () => ({}) };
  await assert.rejects(kmsJwt(kms, "alias/gate", Date.now)(42), /KMS key alias\/gate returned no signature/);
});

function issuer(token: string | undefined = "aws.identity.token") {
  const inputs: GetWebIdentityTokenCommand["input"][] = [];
  const sts: TokenIssuer = {
    async send(command) {
      inputs.push(command.input);
      return { WebIdentityToken: token };
    },
  };
  return { sts, inputs };
}

const federation = {
  baseUrl: "https://api.anthropic.com",
  ruleId: "fdrl_1",
  organizationId: "org-1",
  serviceAccountId: "svac_1",
  workspaceId: "wrkspc_1",
};

test("the identity token from STS is exchanged for a short-lived Anthropic token", () =>
  withFakes(async ({ anthropic }) => {
    const { sts, inputs } = issuer();
    const token = await federated(sts, federation)();
    assert.equal(token.token, "sk-ant-oat01-fake-1");
    assert.deepEqual(inputs, [
      { Audience: ["https://api.anthropic.com"], SigningAlgorithm: "RS256", DurationSeconds: 300 },
    ]);
    assert.deepEqual(anthropic.exchanges[0]?.body, {
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "aws.identity.token",
      federation_rule_id: "fdrl_1",
      organization_id: "org-1",
      service_account_id: "svac_1",
      workspace_id: "wrkspc_1",
    });
  }));

test("the exchange goes to the configured API URL", () =>
  withFakes(async ({ anthropic, anthropicProxyPaths }) => {
    const { sts, inputs } = issuer();
    await federated(sts, { ...federation, baseUrl: ANTHROPIC_PROXY_URL })();
    assert.deepEqual(anthropicProxyPaths, ["/v1/oauth/token"]);
    assert.equal(anthropic.exchanges.length, 1);
    assert.deepEqual(inputs[0]?.Audience, ["https://api.anthropic.com"]);
  }));

test("the service account and the workspace are left out when they are not configured", () =>
  withFakes(async ({ anthropic }) => {
    const { sts } = issuer();
    await federated(sts, { ...federation, serviceAccountId: undefined, workspaceId: undefined })();
    assert.deepEqual(Object.keys(anthropic.exchanges[0]?.body ?? {}), [
      "grant_type",
      "assertion",
      "federation_rule_id",
      "organization_id",
    ]);
  }));

test("an STS answer without a token is an error before anything is sent to Anthropic", () =>
  withFakes(async ({ anthropic }) => {
    const sts: TokenIssuer = { send: async () => ({}) };
    await assert.rejects(federated(sts, federation)(), /STS returned no web identity token/);
    assert.equal(anthropic.exchanges.length, 0);
  }));

test("a client with federated credentials exchanges once and reuses the token", () =>
  withFakes(async ({ anthropic }) => {
    const { sts, inputs } = issuer();
    const client = new Anthropic({ credentials: federated(sts, federation) });
    for (let n = 0; n < 2; n++)
      await client.messages.create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });
    assert.equal(inputs.length, 1);
    assert.deepEqual(anthropic.authorizations, ["Bearer sk-ant-oat01-fake-1", "Bearer sk-ant-oat01-fake-1"]);
  }));

test("a refused exchange is an error that does not repeat the identity token", () =>
  withFakes(async ({ anthropic }) => {
    anthropic.exchangeStatus = 401;
    const { sts } = issuer("aws.secret.token");
    await assert.rejects(federated(sts, federation)(), (error) => {
      assert.match(String(error), /Token exchange failed with status 401/);
      assert.doesNotMatch(String(error), /aws\.secret\.token|echoed/);
      return true;
    });
  }));
