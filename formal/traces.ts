import type { FakePullRequest } from "../fakes/github.ts";
import { withFakes } from "../fakes/msw.ts";
import { withWorkflows } from "../src/delivery.ts";
import { GitHub } from "../src/github.ts";
import { NO_USAGE } from "../src/review.ts";
import { loadStandardRules } from "../src/standard-rules.ts";
import { GATE_CONFIG_PATH } from "../src/verdict.ts";
import { type GitHubClient, processRecords, type WorkerDeps } from "../src/worker.ts";

export const COMMITS = ["c1", "c2", "c3"];
export const BASES = ["main", "other"];
export const MAX_CHANGES = 5;
export const MAX_FAULTS = 2;

const LABEL = "approve-gate/human";
const NUMBER = 1;
const TIP = "a".repeat(40);
const WORKFLOW = "ci.yml";
const CI_RULE = `rules: [{ id: plan, severity: human, check: ci-result, with: { workflow: ${WORKFLOW}, jobs: [plan], title: plan } }]`;
const USED_CI = withWorkflows("", [WORKFLOW]);
const RULES = loadStandardRules("rules", "standard");

interface Delivery {
  id: number;
  payload: Record<string, unknown>;
}

interface Step {
  act: string;
  arg: string | number | null;
  checks: { head: string; base: string; result: string; judged: boolean; ci: boolean }[];
  approvals: string[];
}

export interface Trace {
  safe: [string, string][];
  usesCi: boolean;
  pr: { head: string; base: string; human: boolean; draft: boolean; open: boolean };
  steps: Step[];
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

class Call {
  readonly method: string;
  readonly proceed: () => void;
  readonly fail: (error: Error) => void;

  constructor(method: string, proceed: () => void, fail: (error: Error) => void) {
    this.method = method;
    this.proceed = proceed;
    this.fail = fail;
  }
}

class Run {
  private readonly client: GitHubClient;
  private next = Promise.withResolvers<Call | null>();
  private readonly counts = new Map<string, number>();

  constructor(delivery: Delivery, real: GitHub, deps: Omit<WorkerDeps, "github">) {
    this.client = new Proxy(real, {
      get: (target, method: keyof GitHubClient | "then") => {
        if (method === "then") return undefined;
        return (...args: unknown[]) =>
          new Promise((resolve, reject) => {
            const proceed = () => resolve((target[method] as (...args: unknown[]) => unknown)(...args));
            this.next.resolve(new Call(method, proceed, reject));
          });
      },
    });
    const record = { messageId: String(delivery.id), body: JSON.stringify(delivery.payload) };
    void processRecords([record], { ...deps, github: async () => this.client }, Number.MAX_SAFE_INTEGER).then(
      (failed) => {
        if (failed.length > 0) throw new Error(`delivery ${delivery.id} failed`);
        this.next.resolve(null);
      },
    );
  }

  async pending(): Promise<{ call: Call; act: string } | null> {
    for (;;) {
      const call = await this.next.promise;
      if (call === null) return null;
      const count = (this.counts.get(call.method) ?? 0) + 1;
      this.counts.set(call.method, count);
      this.next = Promise.withResolvers();
      const act = actOf(call.method, count);
      if (act !== null) return { call, act };
      call.proceed();
    }
  }
}

function actOf(method: string, count: number): string | null {
  switch (method) {
    case "pull":
      return count === 1 ? "load" : "recheck";
    case "checks":
      return count === 1 ? "list" : null;
    case "startCheck":
      return "start";
    case "labelEvents":
      return "labels";
    case "files":
      return "judge";
    case "ciJobs":
      return "ci";
    case "finishCheck":
      return "finish";
    case "approve":
    case "dismissApprovals":
      return "settle";
    default:
      return null;
  }
}

export function record(seed: number): Promise<Trace> {
  const next = random(seed);
  const chance = (p: number) => next() < p;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;

  return withFakes(async ({ github: fake }) => {
    const safe = COMMITS.flatMap((c) => BASES.map((b): [string, string] => [c, b])).filter(() => chance(0.5));
    const pr = { head: "c1", base: "main", human: false, draft: chance(0.3), open: true };
    const initial = { ...pr };
    const usesCi = chance(0.6);
    const ci = new Map(COMMITS.map((c) => [c, "running"]));
    const queue: Delivery[] = [];
    const steps: Step[] = [];
    let changes = 0;
    let faults = 0;

    const sync = () => {
      const current: FakePullRequest = {
        number: NUMBER,
        title: "title",
        body: "body",
        draft: pr.draft,
        state: pr.open ? "open" : "closed",
        user: { login: "author", type: "User" },
        head: { sha: pr.head, ref: "topic", repo: { full_name: "o/r" } },
        base: { sha: "base", ref: pr.base, repo: { full_name: "o/r" } },
        labels: pr.human ? [{ name: LABEL }] : [],
        changed_files: 1,
      };
      const patch = `@@ -0,0 +1 @@\n+${pr.head}`;
      const file = { filename: "src/a.ts", status: "modified" as const, additions: 1, deletions: 0, changes: 1, patch };
      fake.addPullRequest("o", "r", current, [file]);
    };
    const deliver = (action: string, extra: Record<string, unknown> = {}) => {
      const common = { action, installation: { id: 7 }, repository: { name: "r", owner: { login: "o" } } };
      const subject =
        action === "rerequested"
          ? { check_run: { name: "approve-gate", head_sha: pr.head, pull_requests: [{ number: NUMBER }] } }
          : { pull_request: { number: NUMBER, head: { sha: pr.head } } };
      queue.push({ id: changes, payload: { ...common, ...subject, ...extra } });
    };
    const observe = (act: string, arg: Step["arg"] = null) => {
      steps.push({
        act,
        arg,
        checks: fake.checkRuns.map((run) => {
          const [kind, , base] = (run.external_id ?? "").split(":");
          return {
            head: run.head_sha,
            base: base ?? "",
            result: run.conclusion ?? "none",
            judged: kind === "judged",
            ci: kind === "judged" && run.external_id?.endsWith(USED_CI) === true,
          };
        }),
        approvals: [
          ...new Set(
            fake
              .reviews("o", "r", NUMBER)
              .filter((review) => review.state === "APPROVED")
              .map((review) => review.commit_id),
          ),
        ],
      });
    };

    const label = (event: "labeled" | "unlabeled") => {
      pr.human = event === "labeled";
      fake.addIssueEvent("o", "r", NUMBER, {
        event,
        label: { name: LABEL },
        actor: { login: "reviewer", type: "User" },
      });
      return () => deliver(event, { label: { name: LABEL } });
    };
    const setCi = (commit: string, state: "ok" | "bad" | "running") => {
      ci.set(commit, state);
      const id = COMMITS.indexOf(commit) + 1;
      const status = state === "running" ? "in_progress" : "completed";
      const conclusion = state === "running" ? null : state === "ok" ? "success" : "failure";
      const jobs = [{ id, name: "plan", conclusion }];
      fake.setWorkflowRun("o", "r", { id, path: WORKFLOW, head_sha: commit, event: "pull_request", status, jobs });
      if (state !== "running" && pr.open) {
        const workflow_run = {
          event: "pull_request",
          path: WORKFLOW,
          head_sha: commit,
          pull_requests: [{ number: NUMBER }],
        };
        const common = {
          action: "completed",
          installation: { id: 7 },
          repository: { name: "r", owner: { login: "o" } },
        };
        queue.push({ id: changes, payload: { ...common, workflow_run } });
      }
      observe(state === "running" ? "ci-rerun" : `ci-${state}`, commit);
    };
    const changeCi = () => {
      const commit = chance(0.7) ? pr.head : pick(COMMITS);
      changes++;
      setCi(commit, ci.get(commit) === "running" ? (chance(0.7) ? "ok" : "bad") : "running");
    };
    const change = () => {
      if (usesCi && chance(0.4)) return changeCi();
      const options: [string, () => () => void][] = [["label", () => label("labeled")]];
      if (pr.human) options[0] = ["unlabel", () => label("unlabeled")];
      if (pr.open) {
        options.push(
          ["push", () => push(pick(COMMITS.filter((c) => c !== pr.head)))],
          ["push", () => push(pick(COMMITS.filter((c) => c !== pr.head)))],
          ["retarget", () => retarget(pick(BASES.filter((b) => b !== pr.base)))],
          ["close", () => set({ open: false }, "closed")],
          pr.draft
            ? ["to-ready", () => set({ draft: false }, "ready_for_review")]
            : ["to-draft", () => set({ draft: true }, "converted_to_draft")],
        );
        if (fake.checkRuns.some((run) => run.head_sha === pr.head))
          options.push(["rerequest", () => set({}, "rerequested")]);
      } else {
        options.push(
          ["reopen", () => set({ open: true }, "reopened")],
          ["reopen", () => set({ open: true }, "reopened")],
        );
      }
      const [act, apply] = pick(options);
      changes++;
      const send = apply();
      sync();
      send();
      observe(act, act === "push" ? pr.head : act === "retarget" ? pr.base : null);
    };
    const set = (values: Partial<typeof pr>, action: string) => {
      Object.assign(pr, values);
      return () => deliver(action);
    };
    const push = (head: string) => {
      const before = pr.head;
      pr.head = head;
      return () => deliver("synchronize", { before });
    };
    const retarget = (base: string) => {
      const from = pr.base;
      pr.base = base;
      return () => deliver("edited", { changes: { base: { ref: { from } } } });
    };

    const deps: Omit<WorkerDeps, "github"> = {
      appId: fake.appId,
      allowedOwners: null,
      model: "model",
      effort: "medium",
      version: "v",
      standardRules: () => RULES,
      gateSwitch: async () => "on",
      now: () => 0,
      log: () => {},
      review: async (rules, context) => {
        const commit = context.files[0]?.patch?.split("+").at(-1);
        const approvable = safe.some(([c, b]) => c === commit && b === context.baseRef);
        const finding = { rule_id: rules[0]?.id ?? "", path: "", line: null, message: "unsafe" };
        return {
          summary: "s",
          findings: approvable ? [] : [finding],
          needsHumanReason: null,
          cleared: [],
          costUsd: 0,
          usage: NO_USAGE,
          model: "model",
        };
      },
    };

    for (const base of BASES) fake.setTip("o", "r", base, TIP);
    if (usesCi) fake.setFile("o", "r", TIP, GATE_CONFIG_PATH, CI_RULE);
    for (const id of COMMITS.keys())
      fake.addJobAnnotation(id + 1, {
        title: "plan",
        message: '{"version":1,"hasChanges":false,"risk":"LOW","reasons":[]}',
      });
    sync();
    deliver("opened");

    const github = new GitHub("token", "o", "r");
    for (;;) {
      if (changes < MAX_CHANGES && chance(0.25)) {
        change();
        continue;
      }
      if (queue.length === 0) {
        if (changes === MAX_CHANGES || chance(0.3)) break;
        continue;
      }
      const delivery = pick(queue);
      const duplicated = faults < MAX_FAULTS && chance(0.05);
      if (duplicated) faults++;
      else queue.splice(queue.indexOf(delivery), 1);
      observe(duplicated ? "take-duplicated" : "take", delivery.id);

      const run = new Run(delivery, github, deps);
      for (let pending = await run.pending(); pending !== null; ) {
        if (changes < MAX_CHANGES && chance(0.12)) {
          change();
          continue;
        }
        if (faults < MAX_FAULTS && chance(0.03)) {
          faults++;
          if (!queue.includes(delivery)) queue.push(delivery);
          observe("crash");
          break;
        }
        const { call, act } = pending;
        const fails = act === "judge" && faults < MAX_FAULTS && chance(0.05);
        if (fails) {
          faults++;
          call.fail(new Error("injected"));
        } else {
          call.proceed();
        }
        pending = await run.pending();
        observe(fails ? "judge-fails" : act);
      }
    }
    observe("quiet");
    return { safe, usesCi, pr: initial, steps };
  });
}

function tla(value: unknown): string {
  if (value === null) return '"none"';
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return String(value).toUpperCase();
  if (Array.isArray(value)) return `<<${value.map(tla).join(", ")}>>`;
  if (typeof value === "object")
    return `[${Object.entries(value)
      .map(([key, field]) => `${key} |-> ${key === "safe" || key === "approvals" ? tlaSet(field) : tla(field)}`)
      .join(", ")}]`;
  return String(value);
}

const tlaSet = (values: unknown[]) => `{${values.map(tla).join(", ")}}`;

export function tracesModule(traces: Trace[]): string {
  return ["---- MODULE Traces ----", `Traces == <<\n${traces.map(tla).join(",\n")}\n>>`, "====", ""].join("\n");
}
