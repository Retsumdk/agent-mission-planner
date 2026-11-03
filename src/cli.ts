import { realpathSync } from "fs";
import { runDemo } from "./demo.js";
import { startServer } from "./server.js";
import { MissionEngine, systemClock, type Clock } from "./engine.js";
import { PlanError } from "./types.js";
import type { Mission, ProgressReport, Task } from "./types.js";

export const FLAG_ALIASES: Readonly<Record<string, string>> = {
  g: "goal",
  w: "weights",
  m: "mission",
  t: "task",
  d: "dep",
  T: "title",
  D: "detail",
  W: "weight",
  o: "outcome",
  n: "note",
  p: "port",
};

export const COMMAND_FLAGS = new Map<string, ReadonlySet<string>>(
  Object.entries({
    create: new Set(["goal", "weights"]),
    "add-task": new Set(["mission", "title", "detail", "weight", "deps"]),
    "add-dep": new Set(["mission", "task", "dep"]),
    start: new Set(["task"]),
    advance: new Set(["task", "outcome", "note"]),
    cancel: new Set(["task", "note"]),
    close: new Set(["mission", "outcome"]),
    show: new Set(["mission"]),
    verify: new Set([]),
    demo: new Set([]),
    serve: new Set(["port"]),
  }),
);

export const USAGE = `amp — mission planner for autonomous agents

Usage: amp <command> [flags]

Commands:
  create  --goal "..." [--weights 1,2,3]     Create a mission; the goal text is
                                             decomposed into a chained task DAG.
  add-task --mission ID --title T [--detail D] [--weight N] [--deps id,id]
  add-dep  --mission ID --task ID --dep ID   Add an edge (validates acyclicity).
  start    --task ID                         Begin work (fails if unmet deps).
  advance  --task ID --outcome done|failed [--note "..."]
  cancel   --task ID [--note "..."]
  close    --mission ID --outcome complete|abandoned
  show     --mission ID                      Tasks, weighted progress, ready
                                             set, blockers, critical path.
  verify                                     Verify the journal hash chain.
  demo                                       Run the deterministic demo.
  serve    [--port 8791]                     HTTP control surface (writes need
                                             AMP_TOKEN; see README).

Exit codes: 0 ok · 2 usage error · 3 plan error · 4 journal error`;

export interface CliIO {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

interface Parsed {
  readonly command: string;
  readonly flags: Map<string, string>;
}

export function parseArgs(argv: readonly string[], aliases: Readonly<Record<string, string>> = FLAG_ALIASES): Parsed {
  if (argv.length === 0) throw new PlanError("usage", USAGE, 2);
  const command = argv[0] as string;
  if (command.startsWith("-")) throw new PlanError("usage", `unknown command ${command}\n\n${USAGE}`, 2);
  const allowed = COMMAND_FLAGS.get(command);
  if (!allowed) throw new PlanError("usage", `unknown command ${command}\n\n${USAGE}`, 2);
  const flags = new Map<string, string>();
  let i = 1;
  while (i < argv.length) {
    const token = argv[i] as string;
    if (!token.startsWith("-")) {
      throw new PlanError("usage", `unexpected argument ${token}\n\n${USAGE}`, 2);
    }
    const isShort = !token.startsWith("--");
    const rawName = isShort ? token.slice(1) : token.slice(2);
    const name = aliases[rawName] ?? rawName;
    if (!allowed.has(name)) {
      throw new PlanError("usage", `unknown flag ${token} for command ${command}`, 2);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("-")) {
      throw new PlanError("usage", `flag ${token} requires a value`, 2);
    }
    flags.set(name, value);
    i += 2;
  }
  return { command, flags };
}

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined) throw new PlanError("usage", `missing required flag --${name}`, 2);
  return value;
}

function optionalFlag(flags: Map<string, string>, name: string): string | undefined {
  return flags.get(name);
}

function numberFlag(flags: Map<string, string>, name: string, fallback: number): number {
  const raw = flags.get(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new PlanError("usage", `--${name} must be a positive number`, 2);
  }
  return value;
}

function listFlag(flags: Map<string, string>, name: string): string[] | undefined {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  const items = raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : undefined;
}

function formatTask(task: Task): string {
  const deps = task.deps.length > 0 ? ` deps=[${task.deps.join(",")}]` : "";
  return `${task.id}  [${task.status}] w=${task.weight} attempts=${task.attempts}${deps}  ${task.title}`;
}

function formatProgress(report: ProgressReport, out: (line: string) => void): void {
  out(`goal: ${report.goal}`);
  out(`progress: ${(report.ratio * 100).toFixed(1)}% (${report.doneWeight}/${report.totalWeight} weight)`);
  const counts = report.counts;
  out(
    `tasks: ${counts.done} done, ${counts.in_progress} in progress, ${counts.ready} ready, ` +
      `${counts.pending} pending, ${counts.failed} failed, ${counts.cancelled} cancelled${report.closed ? " · CLOSED" : ""}`,
  );
  if (report.ready.length > 0) {
    out("ready now:");
    for (const entry of report.ready) out(`  ${entry.taskId}  w=${entry.weight}  ${entry.title}`);
  }
  if (report.blocked.length > 0) {
    out("blocked (waiting on failed/cancelled deps):");
    for (const entry of report.blocked) out(`  ${entry.taskId}  waiting on: ${entry.waitingOn.join(", ")}`);
  }
  if (report.criticalPath.length > 0) {
    out(`critical path: ${report.criticalPath.join(" -> ")}`);
  }
}

export interface RunDeps {
  readonly storePath: string;
  readonly clock?: Clock;
  readonly engine?: MissionEngine;
}

export function run(argv: readonly string[], io: CliIO, deps?: Partial<RunDeps>): number {
  const parsed = parseArgs(argv);
  const storePath = deps?.storePath ?? process.env.AMP_STORE ?? "plan.jsonl";
  const engine = deps?.engine ?? new MissionEngine(storePath, deps?.clock ?? systemClock());
  const { command, flags } = parsed;

  switch (command) {
    case "create": {
      const goal = requireFlag(flags, "goal");
      const weights = listFlag(flags, "weights")?.map((raw) => Number(raw));
      if (weights !== undefined && weights.some((w) => !Number.isFinite(w) || w <= 0)) {
        throw new PlanError("usage", "--weights must be positive numbers separated by commas", 2);
      }
      const mission = engine.createMission(goal, weights ? { stepWeights: weights } : {});
      io.out(`mission ${mission.id}`);
      io.out(`goal: ${mission.goal}`);
      for (const task of engine.tasks(mission.id)) io.out(formatTask(task));
      return 0;
    }
    case "add-task": {
      const addOpts: { detail?: string; weight?: number; deps?: readonly string[] } = {};
      if (flags.has("detail")) {
        const d = optionalFlag(flags, "detail");
        if (d !== undefined) addOpts.detail = d;
      }
      if (flags.has("weight")) addOpts.weight = numberFlag(flags, "weight", 1);
      if (flags.has("deps")) {
        const deps = listFlag(flags, "deps");
        if (deps !== undefined) addOpts.deps = deps;
      }
      const task = engine.addTask(requireFlag(flags, "mission"), requireFlag(flags, "title"), addOpts);
      io.out(`task ${task.id} added to ${task.missionId}`);
      io.out(formatTask(task));
      return 0;
    }
    case "add-dep": {
      const missionId = requireFlag(flags, "mission");
      const taskId = requireFlag(flags, "task");
      const depId = requireFlag(flags, "dep");
      engine.addDependency(missionId, taskId, depId);
      io.out(`dependency added: ${taskId} -> ${depId}`);
      return 0;
    }
    case "start": {
      const task = engine.start(requireFlag(flags, "task"));
      io.out(`task ${task.id} is now ${task.status}`);
      return 0;
    }
    case "advance": {
      const outcome = requireFlag(flags, "outcome");
      if (outcome !== "done" && outcome !== "failed") {
        throw new PlanError("usage", "--outcome must be done or failed", 2);
      }
      const task = engine.advance(requireFlag(flags, "task"), outcome, optionalFlag(flags, "note") ?? "");
      io.out(`task ${task.id} -> ${task.status} (attempt ${task.attempts})`);
      if (task.status === "done") {
        const report = engine.progress(task.missionId);
        io.out(`mission progress: ${(report.ratio * 100).toFixed(1)}%`);
      }
      return 0;
    }
    case "cancel": {
      const task = engine.cancel(requireFlag(flags, "task"), optionalFlag(flags, "note") ?? "cancelled");
      io.out(`task ${task.id} -> ${task.status}`);
      return 0;
    }
    case "close": {
      const outcome = requireFlag(flags, "outcome");
      if (outcome !== "complete" && outcome !== "abandoned") {
        throw new PlanError("usage", "--outcome must be complete or abandoned", 2);
      }
      const mission = engine.closeMission(requireFlag(flags, "mission"), outcome);
      io.out(`mission ${mission.id} closed (${outcome})`);
      return 0;
    }
    case "show": {
      const missionId = requireFlag(flags, "mission");
      const mission: Mission = engine.mission(missionId);
      io.out(`mission ${mission.id} (${mission.closed ? "closed" : "open"})`);
      io.out(`goal: ${mission.goal}`);
      for (const task of engine.tasks(missionId)) io.out(formatTask(task));
      io.out("");
      formatProgress(engine.progress(missionId), io.out);
      return 0;
    }
    case "verify": {
      const result = engine.verify();
      io.out(`journal ok: ${result.records} records, hash chain intact`);
      return 0;
    }
    case "demo": {
      return runDemo(io, storePath);
    }
    case "serve": {
      const port = numberFlag(flags, "port", 8791);
      void startServer(engine, port).then((handle) => {
        io.out(`amp serve listening on http://127.0.0.1:${handle.port}`);
        io.out(`writes ${process.env.AMP_TOKEN ? "require bearer token" : "are DISABLED (no AMP_TOKEN set)"}`);
      });
      return 0;
    }
    default:
      throw new PlanError("usage", `unknown command ${command}\n\n${USAGE}`, 2);
  }
}

/** True when this module was invoked directly (not imported by tests). */
export function invokedDirectly(importMetaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(new URL(importMetaUrl).pathname);
  } catch {
    return false;
  }
}
