import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readVersion } from "./version.ts";

test("the version is the content of the file the build writes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "version-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "version"), " v2026.12.10.5\n");
  assert.equal(readVersion(join(dir, "version")), "v2026.12.10.5");
});

test("a missing or empty version file reads as unknown", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "version-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "version"), "\n");
  assert.equal(readVersion(join(dir, "version")), "unknown");
  assert.equal(readVersion(join(dir, "missing")), "unknown");
});
