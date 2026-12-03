import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { FakeAnthropic, type Scenario } from "./anthropic.ts";
import { type FakeFile, FakeGitHub, type FakePullRequest } from "./github.ts";

export interface PullRequestSetup {
  owner: string;
  repo: string;
  pr: FakePullRequest;
  files: FakeFile[];
}

export interface FileSetup {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  content: string;
}

let github = new FakeGitHub(Number(process.env.FAKE_GITHUB_APP_ID ?? 42));
let anthropic = new FakeAnthropic();

async function toRequest(incoming: IncomingMessage, path: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (typeof value === "string") headers.set(key, value);
  }
  const method = incoming.method ?? "GET";
  return new Request(new URL(path, "http://fake"), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
  });
}

async function control(path: string, request: Request): Promise<Response> {
  const url = new URL(path, "http://fake");
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "POST /reset":
      github = new FakeGitHub(github.appId);
      anthropic = new FakeAnthropic();
      return new Response(null, { status: 204 });
    case "POST /github/pulls": {
      const { owner, repo, pr, files } = (await request.json()) as PullRequestSetup;
      github.addPullRequest(owner, repo, pr, files);
      return new Response(null, { status: 204 });
    }
    case "POST /github/files": {
      const { owner, repo, ref, path: filePath, content } = (await request.json()) as FileSetup;
      github.setFile(owner, repo, ref, filePath, content);
      return new Response(null, { status: 204 });
    }
    case "POST /anthropic/scenarios":
      anthropic.enqueue(...((await request.json()) as Scenario[]));
      return new Response(null, { status: 204 });
    case "GET /github/check-runs":
      return Response.json(github.checkRuns);
    case "GET /github/comments": {
      const q = url.searchParams;
      return Response.json(github.comments(q.get("owner") ?? "", q.get("repo") ?? "", Number(q.get("number"))));
    }
    case "GET /github/requests":
      return Response.json(github.requests);
    case "GET /anthropic/requests":
      return Response.json(anthropic.requests);
    default:
      return Response.json({ message: "Not Found" }, { status: 404 });
  }
}

function dispatch(path: string, request: Request): Promise<Response> {
  const [, prefix] = /^\/([^/]+)/.exec(path) ?? [];
  const rest = path.slice(prefix ? prefix.length + 1 : 0) || "/";
  if (prefix === "github") return github.handle(rebase(request, rest));
  if (prefix === "anthropic") return anthropic.handle(rebase(request, rest));
  if (prefix === "_control") return control(rest, request);
  if (prefix === "health") return Promise.resolve(new Response("ok"));
  return Promise.resolve(Response.json({ message: "Not Found" }, { status: 404 }));
}

function rebase(request: Request, path: string): Request {
  return new Request(new URL(path, "http://fake"), request);
}

async function send(response: Response, out: ServerResponse): Promise<void> {
  out.writeHead(response.status, Object.fromEntries(response.headers));
  out.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer((incoming, out) => {
  const path = incoming.url ?? "/";
  toRequest(incoming, path)
    .then((request) => dispatch(path, request))
    .catch((error: unknown) => Response.json({ message: String(error) }, { status: 500 }))
    .then((response) => send(response, out));
});

const port = Number(process.env.PORT ?? 8080);
server.listen(port, () => console.log(`fakes listening on ${port}`));
