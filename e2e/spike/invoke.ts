import { readFileSync } from "node:fs";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { CreateFunctionCommand, InvokeCommand, LambdaClient, waitUntilFunctionActiveV2 } from "@aws-sdk/client-lambda";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const lambda = new LambdaClient({});
const ssm = new SSMClient({});
const logs = new CloudWatchLogsClient({});

const show = (label: string, value: unknown) => console.log(`--- ${label}\n${JSON.stringify(value, null, 2)}`);

await ssm.send(
  new PutParameterCommand({ Name: "/spike/secret", Value: "s3cret", Type: "SecureString", Overwrite: true }),
);
show(
  "ssm get with decryption",
  (await ssm.send(new GetParameterCommand({ Name: "/spike/secret", WithDecryption: true }))).Parameter,
);

const probe = `
export const handler = async (event) => {
  const out = { node: process.version, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^AWS_|^LAMBDA|^NODE/.test(k) && !/SECRET|TOKEN|KEY/.test(k))) };
  try { await import("@aws-sdk/client-ssm"); out.sdk = "available"; } catch (e) { out.sdk = String(e); }
  try { out.http = (await fetch("http://fakes:8080/health")).status; } catch (e) { out.http = String(e); }
  try { out.internet = (await fetch("https://api.github.com/zen")).status; } catch (e) { out.internet = String(e); }
  return out;
};`;
const { execFileSync } = await import("node:child_process");
execFileSync(
  "bash",
  ["-c", "mkdir -p /tmp/probe && cd /tmp/probe && cat > index.mjs && zip -q ../probe.zip index.mjs"],
  {
    input: probe,
  },
);

for (const [name, zip, handler] of [
  ["probe", "/tmp/probe.zip", "index.handler"],
  ["approve-gate", "code.zip", "handler.handler"],
] as const) {
  await lambda.send(
    new CreateFunctionCommand({
      FunctionName: name,
      Runtime: "nodejs26.x",
      Handler: handler,
      Role: "arn:aws:iam::000000000000:role/spike",
      Code: { ZipFile: readFileSync(zip) },
      Timeout: 60,
      Environment: {
        Variables: {
          GITHUB_APP_ID: "42",
          GITHUB_APP_PRIVATE_KEY_PARAMETER: "/spike/secret",
          ANTHROPIC_API_KEY_PARAMETER: "/spike/secret",
          GITHUB_API_URL: "http://fakes:8080/github",
        },
      },
    }),
  );
  await waitUntilFunctionActiveV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: name });
}

for (const [name, payload] of [
  ["probe", {}],
  [
    "approve-gate",
    {
      Records: [
        {
          messageId: "m1",
          body: JSON.stringify({
            action: "opened",
            installation: { id: 7 },
            repository: { name: "r", owner: { login: "o" } },
            pull_request: { number: 1, head: { sha: "h" } },
          }),
        },
      ],
    },
  ],
] as const) {
  const result = await lambda.send(
    new InvokeCommand({ FunctionName: name, Payload: Buffer.from(JSON.stringify(payload)), LogType: "Tail" }),
  );
  show(`invoke ${name}`, {
    status: result.StatusCode,
    functionError: result.FunctionError,
    payload: Buffer.from(result.Payload ?? []).toString(),
    log: Buffer.from(result.LogResult ?? "", "base64").toString(),
  });
  try {
    const events = await logs.send(new FilterLogEventsCommand({ logGroupName: `/aws/lambda/${name}`, limit: 50 }));
    show(
      `logs ${name}`,
      events.events?.map((e) => e.message),
    );
  } catch (error) {
    show(`logs ${name}`, String(error));
  }
}
