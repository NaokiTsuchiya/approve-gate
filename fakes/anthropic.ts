import type Anthropic from "@anthropic-ai/sdk";

export interface FakeReview {
  summary: string;
  rules?: Record<string, { violated: boolean }>;
  findings: { rule_id: string; path: string; line: number | null; message: string }[];
  needs_human_reason: string | null;
}

export type Scenario =
  | { kind: "review"; review: FakeReview }
  | { kind: "stop"; stopReason: Anthropic.StopReason; text: string }
  | { kind: "content"; content: Anthropic.ContentBlock[] }
  | { kind: "error"; status: number; type: string; message: string }
  | { kind: "stall"; ms: number }
  | { kind: "drop" };

export const cleanReview: FakeReview = { summary: "問題なし", findings: [], needs_human_reason: null };

const usage: Anthropic.Usage = {
  cache_creation: null,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  inference_geo: null,
  input_tokens: 30_000,
  output_tokens: 3_000,
  output_tokens_details: null,
  server_tool_use: null,
  service_tier: "standard",
  speed: "standard",
};

const text = (value: string): Anthropic.TextBlock => ({ type: "text", text: value, citations: null });

function message(content: Anthropic.ContentBlock[], stopReason: Anthropic.StopReason): Anthropic.Message {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-5",
    container: null,
    diagnostics: null,
    content,
    stop_reason: stopReason,
    stop_details: null,
    stop_sequence: null,
    usage,
  };
}

function withRules(review: FakeReview, params: Anthropic.MessageCreateParams): FakeReview {
  const schema = params.output_config?.format?.schema as
    | { properties?: { rules?: { properties?: object } } }
    | undefined;
  const ids = Object.keys(schema?.properties?.rules?.properties ?? {});
  const found = new Set((review.findings ?? []).map((finding) => finding.rule_id));
  return { rules: Object.fromEntries(ids.map((id) => [id, { violated: found.has(id) }])), ...review };
}

export class FakeAnthropic {
  readonly requests: Anthropic.MessageCreateParams[] = [];
  readonly authorizations: (string | null)[] = [];
  readonly exchanges: { body: Record<string, unknown>; beta: string | null }[] = [];
  exchangeStatus = 200;
  private readonly queue: Scenario[] = [];

  enqueue(...scenarios: Scenario[]): void {
    this.queue.push(...scenarios);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/v1/oauth/token") {
      this.exchanges.push({
        body: (await request.json()) as Record<string, unknown>,
        beta: request.headers.get("anthropic-beta"),
      });
      if (this.exchangeStatus !== 200)
        return Response.json({ error: "invalid_grant", assertion: "echoed" }, { status: this.exchangeStatus });
      return Response.json({
        access_token: `sk-ant-oat01-fake-${this.exchanges.length}`,
        token_type: "Bearer",
        expires_in: 600,
      });
    }
    if (request.method !== "POST" || url.pathname !== "/v1/messages") {
      return Response.json(
        { type: "error", error: { type: "not_found_error", message: "not found" } },
        { status: 404 },
      );
    }
    const params = (await request.json()) as Anthropic.MessageCreateParams;
    this.requests.push(params);
    this.authorizations.push(request.headers.get("authorization"));
    const scenario = this.queue.shift() ?? { kind: "review", review: cleanReview };
    switch (scenario.kind) {
      case "review":
        return Response.json(message([text(JSON.stringify(withRules(scenario.review, params)))], "end_turn"));
      case "stop":
        return Response.json(message([text(scenario.text)], scenario.stopReason));
      case "content":
        return Response.json(message(scenario.content, "end_turn"));
      case "stall":
        await new Promise((resolve) => setTimeout(resolve, scenario.ms));
        return Response.json(message([text(JSON.stringify(withRules(cleanReview, params)))], "end_turn"));
      case "drop":
        return Response.error();
      case "error":
        return Response.json(
          { type: "error", error: { type: scenario.type, message: scenario.message } },
          { status: scenario.status, headers: { "x-should-retry": "false" } },
        );
    }
  }
}
