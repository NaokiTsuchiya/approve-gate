import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { CACHE, JAR } from "./tlc.ts";

const TLA2TOOLS = {
  url: "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
  sha256: "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88",
};
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
if (!existsSync(JAR) || digest(readFileSync(JAR)) !== TLA2TOOLS.sha256) {
  const response = await fetch(TLA2TOOLS.url);
  if (!response.ok) throw new Error(`${TLA2TOOLS.url}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (digest(bytes) !== TLA2TOOLS.sha256)
    throw new Error(`${TLA2TOOLS.url}: sha256 が ${digest(bytes)} で、決めた値と違う`);
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(JAR, bytes);
}
