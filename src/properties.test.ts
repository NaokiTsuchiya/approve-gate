import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { stringify } from "yaml";
import { addedLines, type CheckContext } from "./checks/checker.ts";
import { parseCheck, runChecks } from "./checks/index.ts";
import { jobFromDelivery } from "./delivery.ts";
import { mergeRules, parseRepoConfig, type Rule } from "./rules.ts";
import { type ChangedFile, decide, type Finding } from "./verdict.ts";

const id = fc.constantFrom("a", "b", "c", "d", "e");
const severity = fc.constantFrom("human" as const, "warning" as const);
const lineText = fc.string({ maxLength: 8 }).filter((s) => !s.includes("\n"));

const emptyContext = {
  title: "",
  body: "",
  author: "",
  authorType: "User",
  headRef: "",
  fork: false,
  labels: [],
  labelEvents: [],
  baseRef: "main",
  sharedWith: [],
  ci: [],
} satisfies Omit<CheckContext, "files" | "changedFiles">;

const file: fc.Arbitrary<ChangedFile> = fc.record(
  {
    filename: fc.constantFrom("a.ts", "src/b.ts", "db/migrations/1.sql", "README.md"),
    previous_filename: fc.constantFrom("old.ts", "db/migrations/0.sql"),
    additions: fc.nat({ max: 500 }),
    deletions: fc.nat({ max: 500 }),
  },
  { requiredKeys: ["filename", "additions", "deletions"] },
);

test("addedLines numbers each added line by its place in the new file", () => {
  const hunk = fc.record({
    gap: fc.nat({ max: 20 }),
    lines: fc.array(fc.tuple(fc.constantFrom(" ", "-", "+"), lineText), { maxLength: 15 }),
  });
  fc.assert(
    fc.property(fc.array(hunk, { maxLength: 4 }), (hunks) => {
      const patch: string[] = [];
      const expected: { line: number; text: string }[] = [];
      let next = 1;
      for (const { gap, lines } of hunks) {
        next += gap;
        patch.push(`@@ -${next},${lines.length} +${next},${lines.length} @@`);
        for (const [kind, text] of lines) {
          patch.push(`${kind}${text}`);
          if (kind === "+") expected.push({ line: next, text });
          if (kind !== "-") next++;
        }
      }
      assert.deepEqual(addedLines(patch.join("\n")), expected);
    }),
  );
});

test("max-changed-lines reports exactly when the diff is over the limit", () => {
  fc.assert(
    fc.property(fc.array(file, { maxLength: 6 }), fc.integer({ min: 1, max: 3000 }), (files, max) => {
      const rule: Rule = {
        id: "size",
        title: "size",
        severity: "human",
        locked: false,
        body: "",
        source: "standard",
        check: parseCheck("max-changed-lines", { max }),
      };
      const total = files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
      const context = { ...emptyContext, files, changedFiles: files.length };
      assert.equal(runChecks([rule], context).length, total > max ? 1 : 0);
    }),
  );
});

test("changed-paths reports each matching file once, by its new name", () => {
  fc.assert(
    fc.property(fc.array(file, { maxLength: 6 }), (files) => {
      const rule: Rule = {
        id: "paths",
        title: "paths",
        severity: "human",
        locked: false,
        body: "",
        source: "standard",
        check: parseCheck("changed-paths", { paths: ["db/migrations/**"] }),
      };
      const hits = runChecks([rule], { ...emptyContext, files, changedFiles: files.length });
      const expected = files.filter((f) =>
        [f.filename, f.previous_filename].some((name) => name?.startsWith("db/migrations/")),
      );
      assert.deepEqual(
        hits.map((h) => h.path),
        expected.map((f) => f.filename),
      );
    }),
  );
});

const standardRule: fc.Arbitrary<Rule> = fc.record(
  {
    id,
    title: fc.string({ maxLength: 5 }),
    severity,
    locked: fc.boolean(),
    body: fc.string({ maxLength: 5 }),
    source: fc.constant("standard" as const),
  },
  { noNullPrototype: true },
);

const standardRules = fc.uniqueArray(standardRule, { selector: (r) => r.id, maxLength: 5 });

const repoConfigText = fc
  .record(
    {
      extends: fc.oneof(fc.constant("standard"), fc.string({ maxLength: 4 }), fc.integer()),
      disable: fc.oneof(fc.array(fc.oneof(id, fc.integer()), { maxLength: 5 }), fc.string({ maxLength: 3 })),
      override: fc.oneof(
        fc.dictionary(
          id,
          fc.oneof(
            fc.record(
              { severity: fc.oneof(severity, fc.string({ maxLength: 3 })), with: fc.jsonValue({ maxDepth: 2 }) },
              { requiredKeys: [] },
            ),
            fc.constant(null),
            fc.string({ maxLength: 3 }),
          ),
        ),
        fc.jsonValue({ maxDepth: 2 }),
      ),
      rules: fc.oneof(
        fc.array(
          fc.oneof(
            fc.record(
              { id: fc.oneof(id, fc.constantFrom("x", "y")), severity, description: fc.string({ maxLength: 5 }) },
              { requiredKeys: [] },
            ),
            fc.jsonValue({ maxDepth: 1 }),
          ),
          { maxLength: 4 },
        ),
        fc.jsonValue({ maxDepth: 1 }),
      ),
    },
    { requiredKeys: [] },
  )
  .map((config) => stringify(config));

test("a repo config can never weaken a locked rule or shadow a standard one", () => {
  fc.assert(
    fc.property(standardRules, repoConfigText, (standard, text) => {
      const snapshot = structuredClone(standard);
      const { config } = parseRepoConfig(text);
      const { rules } = mergeRules(standard, config);

      assert.deepEqual(standard, snapshot);
      assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
      for (const original of standard) {
        const merged = rules.find((r) => r.id === original.id);
        if (original.locked) assert.deepEqual(merged, original);
        if (merged) assert.equal(merged.source, "standard");
      }
    }),
  );
});

test("parseRepoConfig never throws on any YAML document", () => {
  fc.assert(
    fc.property(fc.jsonValue({ maxDepth: 3 }), (value) => {
      parseRepoConfig(stringify(value));
    }),
  );
});

const finding: fc.Arbitrary<Finding> = fc.record({
  rule_id: fc.oneof(id, fc.constant("unknown")),
  path: fc.constantFrom("", "a.ts", "b.tf"),
  line: fc.oneof(fc.constant(null), fc.integer({ min: -5, max: 50 })),
  message: fc.string({ maxLength: 5 }),
});

test("decide approves only when nothing asks for a human", () => {
  fc.assert(
    fc.property(
      standardRules,
      fc.array(finding, { maxLength: 8 }),
      fc.option(fc.string({ minLength: 1, maxLength: 5 })),
      (rules, findings, humanReason) => {
        const outcome = decide({ rules, findings, summary: "s", humanReason, ruleWarnings: [] });
        const severityOf = (f: Finding) => rules.find((r) => r.id === f.rule_id)?.severity ?? "human";
        const needsHuman = humanReason !== null || findings.some((f) => severityOf(f) === "human");

        assert.equal(outcome.verdict, needsHuman ? "needs_human" : "approve");
        assert.equal(outcome.conclusion, needsHuman ? "action_required" : "success");
        assert.equal(outcome.annotations.length, findings.filter((f) => f.path !== "").length);
        for (const annotation of outcome.annotations) {
          assert.ok(annotation.start_line >= 1);
          assert.equal(annotation.start_line, annotation.end_line);
        }
      },
    ),
  );
});

test("jobFromDelivery returns a job or null for any JSON delivery; only unparseable JSON throws", () => {
  const payload = fc.record(
    {
      action: fc.oneof(fc.constantFrom("opened", "synchronize", "rerequested"), fc.jsonValue({ maxDepth: 0 })),
      installation: fc.oneof(fc.record({ id: fc.oneof(fc.nat(), fc.string()) }), fc.jsonValue({ maxDepth: 1 })),
      repository: fc.oneof(
        fc.record({ name: fc.constant("r"), owner: fc.record({ login: fc.constant("o") }) }),
        fc.jsonValue({ maxDepth: 1 }),
      ),
      pull_request: fc.oneof(
        fc.record(
          {
            number: fc.oneof(fc.nat(), fc.string()),
            head: fc.oneof(fc.record({ sha: fc.string() }), fc.jsonValue({ maxDepth: 0 })),
          },
          { requiredKeys: [] },
        ),
        fc.jsonValue({ maxDepth: 1 }),
      ),
      check_run: fc.oneof(
        fc.record(
          {
            name: fc.constantFrom("approve-gate", "other"),
            head_sha: fc.oneof(fc.string(), fc.integer()),
            pull_requests: fc.oneof(
              fc.array(fc.record({ number: fc.oneof(fc.nat(), fc.string()) })),
              fc.jsonValue({ maxDepth: 0 }),
            ),
          },
          { requiredKeys: [] },
        ),
        fc.jsonValue({ maxDepth: 1 }),
      ),
    },
    { requiredKeys: [] },
  );
  const delivery = fc.oneof(
    payload,
    fc.record({
      Data: fc.oneof(
        payload,
        payload.map((p) => JSON.stringify(p)),
        fc.jsonValue({ maxDepth: 1 }),
      ),
      Metadata: fc.oneof(
        fc.record({ "x-github-event": fc.constantFrom("pull_request", "check_run", "push") }),
        fc.jsonValue({ maxDepth: 0 }),
      ),
    }),
    fc.jsonValue({ maxDepth: 2 }),
  );
  fc.assert(
    fc.property(delivery, (body) => {
      let job: ReturnType<typeof jobFromDelivery>;
      try {
        job = jobFromDelivery(JSON.stringify(body));
      } catch (error) {
        assert.ok(error instanceof SyntaxError, String(error));
        return;
      }
      if (job) {
        assert.equal(typeof job.number, "number");
        assert.equal(typeof job.headSha, "string");
        assert.equal(typeof job.installationId, "number");
      }
    }),
  );
});
