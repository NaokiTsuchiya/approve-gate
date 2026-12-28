import { awsClients, createHandler } from "./lambda.ts";

export const handler = createHandler(process.env, awsClients());
