import { test } from "node:test";
import { buildSystemPrompt, buildUserPrompt } from "./review.ts";

test("system prompt", (t) => {
  t.assert.snapshot(
    buildSystemPrompt([
      { id: "r1", title: "T", severity: "human", locked: false, body: "B", source: "standard" },
      { id: "r2", title: "U", severity: "warning", locked: true, body: "C", source: "repository" },
    ]),
  );
});

test("user prompt wraps the PR and each file in tags that carry the nonce", (t) => {
  t.assert.snapshot(
    buildUserPrompt(
      {
        repository: "o/r",
        number: 7,
        title: "タイトル",
        body: "本文",
        author: "a",
        authorType: "User",
        headRef: "feature",
        fork: false,
        labels: [],
        labelEvents: [],
        baseRef: "main",
        changedFiles: 2,
        sharedWith: [],
        ci: [],
        files: [
          { filename: "a.ts", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+x" },
          { filename: "b.ts", additions: 0, deletions: 1, patch: "@@ -1 +0,0 @@\n-y" },
        ],
      },
      "0123456789abcdef",
    ),
  );
});
