import { http } from "msw";
import { setupServer } from "msw/node";
import { FakeAnthropic } from "./anthropic.ts";
import { FakeGitHub } from "./github.ts";

export interface Fakes {
  github: FakeGitHub;
  anthropic: FakeAnthropic;
  ghesPaths: string[];
}

export const GHES_API_URL = "https://ghes.test/api/v3";

let current: Fakes | null = null;

function active(): Fakes {
  if (!current) throw new Error("request outside withFakes");
  return current;
}

const server = setupServer(
  http.all("https://api.github.com/*", ({ request }) => active().github.handle(request)),
  http.all(`${GHES_API_URL}/*`, ({ request }) => {
    const url = request.url.replace(GHES_API_URL, "https://api.github.com");
    active().ghesPaths.push(new URL(url).pathname);
    return active().github.handle(new Request(url, request));
  }),
  http.all("https://api.anthropic.com/*", ({ request }) => active().anthropic.handle(request)),
);
server.listen({ onUnhandledFrame: "error" });

export async function withFakes<T>(run: (fakes: Fakes) => Promise<T>): Promise<T> {
  current = { github: new FakeGitHub(), anthropic: new FakeAnthropic(), ghesPaths: [] };
  try {
    return await run(current);
  } finally {
    current = null;
  }
}
