import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";
import type { AccessTokenProvider } from "@anthropic-ai/sdk/lib/credentials/types";
import { SignCommand, type SignCommandOutput } from "@aws-sdk/client-kms";
import { GetWebIdentityTokenCommand, type GetWebIdentityTokenCommandOutput } from "@aws-sdk/client-sts";

export const ANTHROPIC_API = "https://api.anthropic.com";
const IDENTITY_TOKEN_SECONDS = 5 * 60;
const JWT_SECONDS = 10 * 60;
const CLOCK_DRIFT_SECONDS = 30;

export interface TokenIssuer {
  send(command: GetWebIdentityTokenCommand): Promise<Pick<GetWebIdentityTokenCommandOutput, "WebIdentityToken">>;
}

export interface Signer {
  send(command: SignCommand): Promise<Pick<SignCommandOutput, "Signature">>;
}

export interface Federation {
  baseUrl: string;
  ruleId: string;
  organizationId: string;
  serviceAccountId: string | undefined;
  workspaceId: string | undefined;
}

export function federated(sts: TokenIssuer, federation: Federation): AccessTokenProvider {
  return oidcFederationProvider({
    async identityTokenProvider() {
      const { WebIdentityToken } = await sts.send(
        new GetWebIdentityTokenCommand({
          Audience: [ANTHROPIC_API],
          SigningAlgorithm: "RS256",
          DurationSeconds: IDENTITY_TOKEN_SECONDS,
        }),
      );
      if (!WebIdentityToken) throw new Error("STS returned no web identity token");
      return WebIdentityToken;
    },
    federationRuleId: federation.ruleId,
    organizationId: federation.organizationId,
    serviceAccountId: federation.serviceAccountId,
    workspaceId: federation.workspaceId,
    baseURL: federation.baseUrl,
    fetch: (input, init) => fetch(input, init),
  });
}

const encode = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

export type CreateJwt = (
  appId: string | number,
  timeDifference?: number,
) => Promise<{ jwt: string; expiresAt: string }>;

export function kmsJwt(kms: Signer, keyId: string, now: () => number): CreateJwt {
  return async (appId, timeDifference = 0) => {
    const issuedAt = Math.floor(now() / 1000) - CLOCK_DRIFT_SECONDS + timeDifference;
    const expiresAt = issuedAt + JWT_SECONDS;
    const header = encode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = encode(JSON.stringify({ iat: issuedAt, exp: expiresAt, iss: appId }));
    const { Signature } = await kms.send(
      new SignCommand({
        KeyId: keyId,
        Message: Buffer.from(`${header}.${claims}`),
        MessageType: "RAW",
        SigningAlgorithm: "RSASSA_PKCS1_V1_5_SHA_256",
      }),
    );
    if (!Signature) throw new Error(`KMS key ${keyId} returned no signature`);
    return { jwt: `${header}.${claims}.${encode(Signature)}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
  };
}
