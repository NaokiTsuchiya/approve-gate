import { parse as parseYaml } from "yaml";
import { parseCheck } from "./checks/index.ts";
import { parseWhen, type When } from "./when.ts";

export type Severity = "human" | "warning";

export interface Rule {
  id: string;
  title: string;
  severity: Severity;
  locked: boolean;
  body: string;
  source: "standard" | "repository";
  check?: CheckSpec;
  when?: When;
}

export interface CheckSpec {
  name: string;
  params: unknown;
}

export type Mode = "enforce" | "observe";

export interface RepoConfig {
  extends: string;
  mode: Mode;
  rules: Rule[];
  override: Record<string, { severity?: Severity; with?: unknown }>;
  disable: string[];
}

export interface RuleSet {
  rules: Rule[];
  warnings: string[];
}

const SEVERITIES: readonly Severity[] = ["human", "warning"];

function isSeverity(value: unknown): value is Severity {
  return (SEVERITIES as readonly unknown[]).includes(value);
}

export function parseRuleFile(text: string): Omit<Rule, "source"> {
  const match = /^---\n(?<front>[\s\S]*?)\n---\n?(?<body>[\s\S]*)$/.exec(text)?.groups as
    | { front: string; body: string }
    | undefined;
  if (!match) throw new Error("rule file has no front matter");
  const meta = (parseYaml(match.front) ?? {}) as Record<string, unknown>;
  if (typeof meta.id !== "string" || meta.id === "") throw new Error("rule has no id");
  if (!isSeverity(meta.severity)) throw new Error(`rule ${meta.id} has an invalid severity`);
  return {
    id: meta.id,
    title: typeof meta.title === "string" ? meta.title : meta.id,
    severity: meta.severity,
    locked: meta.locked === true,
    body: match.body.trim(),
    ...(meta.check === undefined ? {} : { check: parseCheck(meta.check, meta.with) }),
    ...(meta.when === undefined ? {} : { when: parseWhen(meta.when) }),
  };
}

export function parseRepoConfig(text: string | null): { config: RepoConfig; warnings: string[] } {
  const config: RepoConfig = { extends: "standard", mode: "enforce", rules: [], override: {}, disable: [] };
  const warnings: string[] = [];
  if (text === null) return { config, warnings };

  const raw = (parseYaml(text) ?? {}) as Record<string, unknown>;
  if (typeof raw.extends === "string") config.extends = raw.extends;
  if (raw.mode === "enforce" || raw.mode === "observe") config.mode = raw.mode;
  else if (raw.mode !== undefined) warnings.push(`mode: ${JSON.stringify(raw.mode)} は enforce か observe にする`);

  if (Array.isArray(raw.rules)) {
    for (const entry of raw.rules as Record<string, unknown>[]) {
      const hasCheck = entry?.check !== undefined;
      if (
        typeof entry?.id !== "string" ||
        (typeof entry.description !== "string" && !hasCheck) ||
        !isSeverity(entry.severity)
      ) {
        warnings.push(`rules の項目を読めない: ${JSON.stringify(entry)}`);
        continue;
      }
      let check: CheckSpec | undefined;
      try {
        check = hasCheck ? parseCheck(entry.check, entry.with) : undefined;
      } catch (error) {
        warnings.push(`rules.${entry.id}: ${(error as Error).message}`);
        continue;
      }
      let when: When | undefined;
      try {
        when = entry.when === undefined ? undefined : parseWhen(entry.when);
      } catch (error) {
        warnings.push(`rules.${entry.id}: ${(error as Error).message}。条件なしで、すべての PR に適用する`);
      }
      config.rules.push({
        id: entry.id,
        title: typeof entry.title === "string" ? entry.title : entry.id,
        severity: entry.severity,
        locked: false,
        body: typeof entry.description === "string" ? entry.description.trim() : "",
        source: "repository",
        ...(check ? { check } : {}),
        ...(when ? { when } : {}),
      });
    }
  }

  if (raw.override && typeof raw.override === "object") {
    for (const [id, value] of Object.entries(raw.override as Record<string, Record<string, unknown>>)) {
      if (value?.severity !== undefined && !isSeverity(value.severity)) {
        warnings.push(`override.${id} の severity が不正`);
        continue;
      }
      if (value?.severity === undefined && value?.with === undefined) {
        warnings.push(`override.${id} に severity も with もない`);
        continue;
      }
      config.override[id] = {
        ...(value.severity === undefined ? {} : { severity: value.severity as Severity }),
        ...(value.with === undefined ? {} : { with: value.with }),
      };
    }
  }

  if (Array.isArray(raw.disable)) {
    config.disable = raw.disable.filter((id): id is string => typeof id === "string");
  }

  return { config, warnings };
}

export function mergeRules(standard: Rule[], config: RepoConfig): RuleSet {
  const warnings: string[] = [];
  const byId = new Map(standard.map((rule) => [rule.id, { ...rule }]));

  for (const id of config.disable) {
    const rule = byId.get(id);
    if (!rule) warnings.push(`disable: ${id} は標準ルールにない`);
    else if (rule.locked) warnings.push(`disable: ${id} は locked なので無効化できない`);
    else byId.delete(id);
  }

  for (const [id, { severity, with: params }] of Object.entries(config.override)) {
    const rule = byId.get(id);
    if (!rule) warnings.push(`override: ${id} は有効なルールにない`);
    else if (rule.locked) warnings.push(`override: ${id} は locked なので変えられない`);
    else {
      if (severity) rule.severity = severity;
      if (params !== undefined) {
        if (!rule.check) warnings.push(`override: ${id} は check のルールではないので with を変えられない`);
        else {
          try {
            rule.check = parseCheck(rule.check.name, mergeParams(rule.check.params, params));
          } catch (error) {
            warnings.push(`override.${id}: ${(error as Error).message}`);
          }
        }
      }
    }
  }

  for (const rule of config.rules) {
    if (standard.some((s) => s.id === rule.id))
      warnings.push(`rules: ${rule.id} は標準ルールと id が重なるので無視した`);
    else byId.set(rule.id, rule);
  }

  return { rules: [...byId.values()], warnings };
}

function mergeParams(base: unknown, patch: unknown): unknown {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  return isObject(base) && isObject(patch) ? { ...base, ...patch } : patch;
}
