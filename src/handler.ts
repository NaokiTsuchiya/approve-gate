import { SSMClient } from "@aws-sdk/client-ssm";
import { createHandler } from "./lambda.ts";

export const handler = createHandler(process.env, new SSMClient({}));
