import { findReport, type IssueComment, renderComment } from "./report.ts";

const env = (name: string) => process.env[name] ?? "";
const api = `${env("GITHUB_API_URL")}/repos/${env("GITHUB_REPOSITORY")}/issues`;
const headers = {
  accept: "application/vnd.github+json",
  authorization: `Bearer ${env("GITHUB_TOKEN")}`,
  "x-github-api-version": "2022-11-28",
};

async function request(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${url}: ${response.status} ${await response.text()}`);
  return response.json();
}

async function existing(): Promise<number | undefined> {
  for (let page = 1; ; page++) {
    const comments = (await request(`${api}/${env("PR_NUMBER")}/comments?per_page=100&page=${page}`)) as IssueComment[];
    const id = findReport(comments);
    if (id !== undefined || comments.length < 100) return id;
  }
}

const body = renderComment({
  sha: env("HEAD_SHA"),
  coverage: env("COVERAGE"),
  testResult: env("TEST_RESULT"),
  mutation: env("MUTATION"),
  mutationResult: env("MUTATION_RESULT"),
});
const id = await existing();
const json = JSON.stringify({ body });
if (id === undefined) await request(`${api}/${env("PR_NUMBER")}/comments`, { method: "POST", body: json });
else await request(`${api}/comments/${id}`, { method: "PATCH", body: json });
console.log(id === undefined ? "コメントを作成しました" : `コメント ${id} を更新しました`);
