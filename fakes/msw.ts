import { http } from "msw";
import { setupServer } from "msw/node";
import { FakeAnthropic } from "./anthropic.ts";
import { FakeAppConfig } from "./appconfig.ts";
import { FakeGitHub } from "./github.ts";

export interface Fakes {
  github: FakeGitHub;
  anthropic: FakeAnthropic;
  appConfig: FakeAppConfig;
  ghesPaths: string[];
  anthropicProxyPaths: string[];
}

export const GHES_API_URL = "https://ghes.test/api/v3";
export const ANTHROPIC_PROXY_URL = "https://anthropic.test";
export const APPCONFIG_AGENT_URL = "http://appconfig.test";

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
  http.all(`${ANTHROPIC_PROXY_URL}/*`, ({ request }) => {
    active().anthropicProxyPaths.push(new URL(request.url).pathname);
    return active().anthropic.handle(request);
  }),
  http.all(`${APPCONFIG_AGENT_URL}/*`, ({ request }) => active().appConfig.handle(request)),
  http.all("http://localhost:2772/*", ({ request }) => {
    active().appConfig.local = true;
    return active().appConfig.handle(request);
  }),
);
server.listen({ onUnhandledFrame: "error" });

export async function withFakes<T>(run: (fakes: Fakes) => Promise<T>): Promise<T> {
  current = {
    github: new FakeGitHub(),
    anthropic: new FakeAnthropic(),
    appConfig: new FakeAppConfig(),
    ghesPaths: [],
    anthropicProxyPaths: [],
  };
  try {
    return await run(current);
  } finally {
    current = null;
  }
}
