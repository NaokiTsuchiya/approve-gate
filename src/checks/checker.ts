import type { z } from "zod";
import type { ChangedFile } from "../verdict.ts";

export interface LabelEvent {
  action: "labeled" | "unlabeled";
  label: string;
  actor: string | null;
  actorType: string | null;
}

export interface CiJob {
  workflow: string;
  name: string;
  conclusion: string;
  results: { title: string; message: string }[];
}

export interface CheckContext {
  title: string;
  body: string;
  author: string;
  baseRef: string;
  authorType: string;
  headRef: string;
  fork: boolean;
  labels: string[];
  labelEvents: LabelEvent[];
  files: ChangedFile[];
  changedFiles: number;
  sharedWith: number[];
  ci: CiJob[];
}

export interface CheckHit {
  path: string;
  line: number | null;
  message: string;
}

export interface Checker<Params> {
  name: string;
  params: z.ZodType<Params>;
  run(params: Params, context: CheckContext): CheckHit[];
}

export function defineChecker<Params>(checker: Checker<Params>): Checker<Params> {
  return checker;
}

export function addedLines(patch: string | undefined): { line: number; text: string }[] {
  if (!patch) return [];
  const added: { line: number; text: string }[] = [];
  let line = 0;
  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+")) added.push({ line: line++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) line++;
  }
  return added;
}
