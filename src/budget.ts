import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";

export interface Budget {
  spent(): Promise<number>;
  record(costUsd: number): Promise<void>;
}

export function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export class DynamoBudget implements Budget {
  private readonly client: DynamoDBClient;
  private readonly table: string;
  private readonly now: () => Date;

  constructor(client: DynamoDBClient, table: string, now: () => Date = () => new Date()) {
    this.client = client;
    this.table = table;
    this.now = now;
  }

  async spent(): Promise<number> {
    const result = await this.client.send(
      new GetItemCommand({ TableName: this.table, Key: { month: { S: monthKey(this.now()) } }, ConsistentRead: true }),
    );
    return Number(result.Item?.spent_usd?.N ?? 0);
  }

  async record(costUsd: number): Promise<void> {
    await this.client.send(
      new UpdateItemCommand({
        TableName: this.table,
        Key: { month: { S: monthKey(this.now()) } },
        UpdateExpression: "ADD spent_usd :c, reviews :one",
        ExpressionAttributeValues: { ":c": { N: costUsd.toFixed(6) }, ":one": { N: "1" } },
      }),
    );
  }
}
