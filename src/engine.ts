import { createHash } from "crypto";
import { PlanStore } from "./store.js";
import { decomposeGoal } from "./decompose.js";
import { TaskGraph } from "./graph.js";
import {
  PlanError,
  type Mission,
  type PlanRecord,
  type ProgressReport,
  type Task,
  type TaskStatus,
} from "./types.js";

export type Clock = () => string;

export function systemClock(): Clock {
  return () => new Date().toISOString();
}

export interface MissionSummary {
  readonly id: string;
  readonly goal: string;
  readonly createdAt: string;
  readonly closed: boolean;
  readonly tasks: number;
  readonly progress: number;
}

function shortId(seed: string, prefix: string): string {
  const hash = createHash("sha256").update(seed).digest("hex");
  return `${prefix}_${hash.slice(0, 10)}`;
}

/**
 * Mission lifecycle engine: goal decomposition, DAG task management,
 * attempt tracking, weighted progress. Deterministic given the same
 * operations and injected clock. Every mutation is journaled to the
 * append-only store and replayed on construction.
 */
export class MissionEngine {
  private readonly store: PlanStore;
  private readonly clock: Clock;
  private readonly missions = new Map<string, Mission>();
  private readonly tasksByMission = new Map<string, Task[]>();
  private readonly taskIndex = new Map<string, Task>();
  private seq = 0;

  constructor(storePath: string, clock: Clock = systemClock()) {
    this.store = new PlanStore(storePath);
    this.clock = clock;
    const records = this.store.load();
    this.seq = records.length;
    for (const record of records) this.apply(record);
  }

  get storePath(): string {
    return this.store.path;
  }

  private apply(record: PlanRecord): void {
    if (record.kind === "mission") {
      const mission = record.mission;
      this.missions.set(mission.id, mission);
      if (!this.tasksByMission.has(mission.id)) this.tasksByMission.set(mission.id, []);
    } else if (record.kind === "task") {
      const task = record.task;
      const list = this.tasksByMission.get(task.missionId);
      if (!list) throw new PlanError("orphan-task", `task ${task.id} references unknown mission ${task.missionId}`);
      list.push(task);
      this.taskIndex.set(task.id, task);
    } else if (record.kind === "task-update") {
      const task = this.taskIndex.get(record.taskId);
      if (!task) throw new PlanError("unknown-task", `update references unknown task ${record.taskId}`);
      task.status = record.status;
      task.attempts = record.attempts;
      task.updatedAt = record.at;
    } else if (record.kind === "task-dep") {
      const task = this.taskIndex.get(record.taskId);
      if (!task) throw new PlanError("unknown-task", `dependency references unknown task ${record.taskId}`);
      task.deps.push(record.depId);
      task.updatedAt = record.at;
    } else {
      const mission = this.missions.get(record.missionId);
      if (!mission) throw new PlanError("unknown-mission", `close references unknown mission ${record.missionId}`);
      mission.closed = true;
      mission.closedAt = record.at;
    }
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private commit(record: PlanRecord): void {
    const appended = this.store.append(record);
    this.apply(appended);
  }

  createMission(goal: string, opts: { stepWeights?: readonly number[] } = {}): Mission {
    const trimmed = goal.trim();
    if (trimmed.length === 0) throw new PlanError("empty-goal", "goal text is empty");
    if (this.missionByGoal(trimmed)) {
      throw new PlanError("duplicate-mission", "duplicate mission: a mission with this exact goal already exists");
    }
    const at = this.clock();
    const mission: Mission = {
      id: shortId(`${trimmed}|${at}|${this.seq + 1}`, "msn"),
      goal: trimmed,
      createdAt: at,
      closed: false,
      seq: this.nextSeq(),
    };
    this.commit({ kind: "mission", mission, seq: mission.seq });
    this.materializeSteps(mission, decomposeGoal(trimmed), opts.stepWeights);
    return mission;
  }

  private materializeSteps(
    mission: Mission,
    steps: readonly string[],
    weights?: readonly number[],
  ): void {
    let prev: string | null = null;
    for (let i = 0; i < steps.length; i++) {
      const title = steps[i] as string;
      const weight = weights?.[i] ?? 1;
      if (!Number.isFinite(weight) || weight <= 0) {
        throw new PlanError("bad-weight", "step weight must be a positive finite number");
      }
      const deps = prev ? [prev] : [];
      const task: Task = {
        id: shortId(`${mission.id}|${i}|${title}`, "tsk"),
        missionId: mission.id,
        title,
        detail: `Step ${i + 1} of ${steps.length} for mission "${mission.goal}"`,
        weight,
        deps,
        status: "pending",
        attempts: 0,
        createdAt: mission.createdAt,
        updatedAt: mission.createdAt,
        seq: this.nextSeq(),
      };
      this.commit({ kind: "task", task, seq: task.seq });
      prev = task.id;
    }
  }

  addTask(
    missionId: string,
    title: string,
    opts: { detail?: string; weight?: number; deps?: readonly string[] } = {},
  ): Task {
    const mission = this.missions.get(missionId);
    if (!mission) throw new PlanError("unknown-mission", `mission ${missionId} does not exist`);
    if (mission.closed) throw new PlanError("mission-closed", `mission ${missionId} is closed`);
    const titleTrimmed = title.trim();
    if (titleTrimmed.length === 0) throw new PlanError("empty-title", "task title is empty");
    const weight = opts.weight ?? 1;
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new PlanError("bad-weight", "task weight must be a positive finite number");
    }
    const deps = [...(opts.deps ?? [])];
    const known = new Set((this.tasksByMission.get(missionId) ?? []).map((t) => t.id));
    for (const dep of deps) {
      if (!known.has(dep)) {
        throw new PlanError("unknown-task", `dependency ${dep} does not exist in mission ${missionId}`);
      }
      if (dep === titleTrimmed) throw new PlanError("unknown-task", "dependency id must be a task id");
    }
    const at = this.clock();
    const task: Task = {
      id: shortId(`${missionId}|${titleTrimmed}|${at}|${this.seq + 1}`, "tsk"),
      missionId,
      title: titleTrimmed,
      detail: opts.detail ?? "",
      weight,
      deps,
      status: "pending",
      attempts: 0,
      createdAt: at,
      updatedAt: at,
      seq: this.nextSeq(),
    };
    this.commit({ kind: "task", task, seq: task.seq });
    return task;
  }

  addDependency(missionId: string, taskId: string, depId: string): void {
    const graph = this.graph(missionId);
    const task = this.getTask(taskId);
    if (task.missionId !== missionId) {
      throw new PlanError("cross-mission", `task ${taskId} does not belong to mission ${missionId}`);
    }
    const dep = this.getTask(depId);
    if (dep.missionId !== missionId) {
      throw new PlanError("cross-mission", `dependency ${depId} does not belong to mission ${missionId}`);
    }
    if (task.deps.includes(depId)) throw new PlanError("duplicate-dep", `task ${taskId} already depends on ${depId}`);
    graph.addDependency(taskId, depId);
    this.commit({ kind: "task-dep", taskId, depId, at: this.clock(), seq: this.nextSeq() });
  }

  start(taskId: string): Task {
    const task = this.getTask(taskId);
    if (task.status !== "pending" && task.status !== "ready" && task.status !== "failed") {
      throw new PlanError("bad-transition", `task ${taskId} is ${task.status}; cannot start`);
    }
    if (task.status !== "failed") {
      const unmet = task.deps.filter((d) => this.getTask(d).status !== "done");
      if (unmet.length > 0) {
        throw new PlanError("not-ready", `task ${taskId} is waiting on: ${unmet.join(", ")}`);
      }
    }
    this.update(taskId, "in_progress", "started");
    return this.getTask(taskId);
  }

  advance(taskId: string, outcome: "done" | "failed", note = ""): Task {
    const task = this.getTask(taskId);
    if (task.status === "done") throw new PlanError("bad-transition", `task ${taskId} is already done`);
    if (task.status === "cancelled") throw new PlanError("bad-transition", `task ${taskId} is cancelled`);
    if (outcome === "done" && task.status !== "in_progress" && task.status !== "failed" && task.status !== "ready") {
      const unmet = task.deps.filter((d) => this.getTask(d).status !== "done");
      if (unmet.length > 0) {
        throw new PlanError("not-ready", `task ${taskId} cannot complete; waiting on: ${unmet.join(", ")}`);
      }
    }
    this.update(taskId, outcome, note, task.attempts + 1);
    return this.getTask(taskId);
  }

  cancel(taskId: string, note = "cancelled"): Task {
    const task = this.getTask(taskId);
    if (task.status === "done") throw new PlanError("bad-transition", `task ${taskId} is done; cannot cancel`);
    this.update(taskId, "cancelled", note);
    return this.getTask(taskId);
  }

  private update(taskId: string, status: TaskStatus, note: string, attempts?: number): void {
    const task = this.taskIndex.get(taskId);
    if (!task) throw new PlanError("unknown-task", `task ${taskId} does not exist`);
    const record: PlanRecord = {
      kind: "task-update",
      taskId,
      missionId: task.missionId,
      status,
      attempts: attempts ?? task.attempts,
      note,
      at: this.clock(),
      seq: this.nextSeq(),
    };
    this.commit(record);
  }

  closeMission(missionId: string, outcome: "complete" | "abandoned"): Mission {
    const mission = this.mission(missionId);
    if (mission.closed) throw new PlanError("mission-closed", `mission ${missionId} is already closed`);
    if (outcome === "complete") {
      const unfinished = (this.tasksByMission.get(missionId) ?? [])
        .filter((t) => t.status !== "done" && t.status !== "cancelled");
      if (unfinished.length > 0) {
        throw new PlanError(
          "incomplete",
          `cannot mark complete: ${unfinished.length} task(s) still open (${unfinished.map((t) => t.id).join(", ")})`,
        );
      }
    }
    this.commit({ kind: "mission-close", missionId, outcome, at: this.clock(), seq: this.nextSeq() });
    return this.mission(missionId);
  }

  getTask(taskId: string): Task {
    const task = this.taskIndex.get(taskId);
    if (!task) throw new PlanError("unknown-task", `task ${taskId} does not exist`);
    return task;
  }

  mission(id: string): Mission {
    const mission = this.missions.get(id);
    if (!mission) throw new PlanError("unknown-mission", `mission ${id} does not exist`);
    return mission;
  }

  missionByGoal(goal: string): Mission | undefined {
    for (const mission of this.missions.values()) {
      if (mission.goal === goal) return mission;
    }
    return undefined;
  }

  listMissions(): readonly MissionSummary[] {
    return [...this.missions.values()]
      .sort((a, b) => a.seq - b.seq)
      .map((m) => {
        const tasks = this.tasksByMission.get(m.id) ?? [];
        const totalWeight = tasks.reduce((sum, t) => sum + t.weight, 0);
        const doneWeight = tasks.reduce((sum, t) => (t.status === "done" ? sum + t.weight : sum), 0);
        return {
          id: m.id,
          goal: m.goal,
          createdAt: m.createdAt,
          closed: m.closed,
          tasks: tasks.length,
          progress: totalWeight > 0 ? doneWeight / totalWeight : 0,
        };
      });
  }

  tasks(missionId: string): readonly Task[] {
    this.mission(missionId);
    return (this.tasksByMission.get(missionId) ?? []).slice().sort((a, b) => a.seq - b.seq);
  }

  private graph(missionId: string): TaskGraph {
    this.mission(missionId);
    const graph = new TaskGraph();
    for (const task of this.tasksByMission.get(missionId) ?? []) {
      graph.add({ ...task, deps: [...task.deps] });
    }
    return graph;
  }

  progress(missionId: string): ProgressReport {
    const mission = this.mission(missionId);
    const tasks = this.tasks(missionId);
    const counts: Record<TaskStatus, number> = {
      pending: 0, ready: 0, in_progress: 0, done: 0, failed: 0, cancelled: 0,
    };
    let totalWeight = 0;
    let doneWeight = 0;
    for (const task of tasks) {
      counts[task.status] += 1;
      totalWeight += task.weight;
      if (task.status === "done") doneWeight += task.weight;
    }
    const graph = this.graph(missionId);
    const ready = graph.readySet().map((id) => {
      const task = this.getTask(id);
      return { taskId: id, title: task.title, weight: task.weight };
    });
    const blocked = graph
      .blockedSet()
      .map((b) => ({
        taskId: b.taskId,
        waitingOn: b.waitingOn.filter((d) => {
          const dep = this.taskIndex.get(d);
          return dep !== undefined && (dep.status === "failed" || dep.status === "cancelled");
        }),
      }))
      .filter((b) => b.waitingOn.length > 0);
    const failed = tasks.filter((t) => t.status === "failed").map((t) => t.id);
    return {
      missionId,
      goal: mission.goal,
      totalWeight,
      doneWeight,
      ratio: totalWeight > 0 ? doneWeight / totalWeight : 0,
      counts,
      ready,
      blocked,
      failed,
      criticalPath: graph.criticalPath(),
      closed: mission.closed,
    };
  }

  verify(): { ok: true; records: number } {
    return PlanStore.verify(this.store.path);
  }
}
