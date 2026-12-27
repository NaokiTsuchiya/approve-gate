import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { FakeAnthropic, type Scenario } from "./anthropic.ts";

let anthropic = new FakeAnthropic();

async function toRequest(incoming: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  const method = incoming.method ?? "GET";
  return new Request(new URL(incoming.url ?? "/", "http://fake"), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? null : Buffer.concat(chunks),
  });
}

async function dispatch(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  switch (`${request.method} ${pathname}`) {
    case "GET /health":
      return new Response("ok");
    case "POST /_control/reset":
      anthropic = new FakeAnthropic();
      return new Response(null, { status: 204 });
    case "POST /_control/scenarios":
      anthropic.enqueue(...((await request.json()) as Scenario[]));
      return new Response(null, { status: 204 });
    case "GET /_control/requests":
      return Response.json(anthropic.requests);
    case "GET /_control/exchanges":
      return Response.json(anthropic.exchanges);
    case "GET /_control/authorizations":
      return Response.json(anthropic.authorizations);
    default:
      return anthropic.handle(request);
  }
}

async function send(response: Response, out: ServerResponse): Promise<void> {
  out.writeHead(response.status, Object.fromEntries(response.headers));
  out.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer((incoming, out) => {
  toRequest(incoming)
    .then(dispatch)
    .catch((error: unknown) => Response.json({ message: String(error) }, { status: 500 }))
    .then((response) => send(response, out));
});

const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`fake Anthropic API listening on ${port}`));
