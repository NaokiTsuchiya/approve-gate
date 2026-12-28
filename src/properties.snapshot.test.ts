import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const INTRO = `# プロパティベーステストが確かめる性質

\`src/properties.test.ts\` のテスト名から作る一覧。手で編集しない。テストを変えたら \`pnpm run test:no-coverage --test-update-snapshots\` で書き直し、差分を見て commit する。

`;

const calls = readFileSync(join(import.meta.dirname, "properties.test.ts"), "utf8")
  .split("\n")
  .filter((line) => /^\s*test(\.\w+)?\(/.test(line));
const property = (line: string) => line.match(/^test\("(.+)", /)?.[1];

test("every property has a name on one line, so that the list can hold it", () => {
  assert.deepEqual(
    calls.filter((line) => property(line) === undefined),
    [],
  );
});

test("docs/properties.md lists the properties", (t) => {
  const list = calls.map((line) => `- ${property(line)}\n`).join("");
  t.assert.fileSnapshot(INTRO + list, join(import.meta.dirname, "../docs/properties.md"), {
    serializers: [(value) => value],
  });
});
