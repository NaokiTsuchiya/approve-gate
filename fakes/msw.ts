import { http } from "msw";
import { setupServer } from "msw/node";
import { FakeAnthropic } from "./anthropic.ts";
import { FakeGitHub } from "./github.ts";

export interface Fakes {
  github: FakeGitHub;
  anthropic: FakeAnthropic;
}

let current: Fakes | null = null;

function active(): Fakes {
  if (!current) throw new Error("request outside withFakes");
  return current;
}

const server = setupServer(
  http.all("https://api.github.com/*", ({ request }) => active().github.handle(request)),
  http.all("https://api.anthropic.com/*", ({ request }) => active().anthropic.handle(request)),
);
server.listen({ onUnhandledFrame: "error" });

export async function withFakes<T>(run: (fakes: Fakes) => Promise<T>): Promise<T> {
  current = { github: new FakeGitHub(), anthropic: new FakeAnthropic() };
  try {
    return await run(current);
  } finally {
    current = null;
  }
}
