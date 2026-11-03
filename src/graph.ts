import { PlanError, type Task, type TaskStatus } from "./types.js";

/**
 * Directed acyclic task graph for one mission.
 *
 * Owns dependency validation (cycle rejection), topological ordering, and
 * readiness computation. A task is `ready` when every dependency is `done`.
 */

export class TaskGraph {
  private readonly tasks: Map<string, Task> = new Map();

  add(task: Task): void {
    if (this.tasks.has(task.id)) {
      throw new PlanError("duplicate-task", `task ${task.id} already exists`);
    }
    // Normalize: graph fixtures and library callers may omit bookkeeping
    // fields; the graph treats a missing status as "pending".
    this.tasks.set(task.id, {
      ...task,
      deps: [...task.deps],
      status: task.status ?? "pending",
      attempts: task.attempts ?? 0,
      createdAt: task.createdAt ?? "",
      updatedAt: task.updatedAt ?? "",
      seq: task.seq ?? 0,
    });
  }

  has(id: string): boolean {
    return this.tasks.has(id);
  }

  get(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) {
      throw new PlanError("unknown-task", `task ${id} does not exist`);
    }
    return task;
  }

  all(): readonly Task[] {
    return [...this.tasks.values()].sort((a, b) => a.seq - b.seq);
  }

  /**
   * Adds `depId` as a prerequisite of `taskId`, rejecting self-loops,
   * unknown ids, and any edge that would create a cycle.
   */
  addDependency(taskId: string, depId: string): void {
    if (taskId === depId) {
      throw new PlanError("self-dependency", `task ${taskId} cannot depend on itself`);
    }
    const task = this.get(taskId);
    this.get(depId);
    if (task.deps.includes(depId)) {
      throw new PlanError("duplicate-dependency", `${taskId} already depends on ${depId}`);
    }
    if (this.reaches(depId, taskId)) {
      throw new PlanError("cycle", `dependency ${taskId} -> ${depId} would create a cycle`);
    }
    task.deps.push(depId);
  }

  /** True when `from` can reach `to` through dependency edges. */
  private reaches(from: string, to: string): boolean {
    const stack: string[] = [from];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (current === to) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      const task = this.tasks.get(current);
      if (!task) continue;
      for (const dep of task.deps) stack.push(dep);
    }
    return false;
  }

  /** Depth-first topological order; cycles cannot exist but the guard stays. */
  topoOrder(): readonly string[] {
    const order: string[] = [];
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string): void => {
      const s = state.get(id);
      if (s === "done") return;
      if (s === "visiting") {
        throw new PlanError("cycle", `cycle detected at ${id}`);
      }
      state.set(id, "visiting");
      const task = this.tasks.get(id);
      if (task) {
        for (const dep of task.deps) visit(dep);
      }
      state.set(id, "done");
      order.push(id);
    };
    for (const task of this.all()) visit(task.id);
    return order;
  }

  /**
   * Tasks whose deps are all `done` and that are themselves still actionable
   * (`pending` or `ready`), ordered topologically.
   */
  readySet(): readonly string[] {
    return this.topoOrder().filter((id) => {
      const task = this.tasks.get(id) as Task;
      if (task.status !== "pending" && task.status !== "ready") return false;
      return task.deps.every((dep) => {
        const d = this.tasks.get(dep);
        return d !== undefined && d.status === "done";
      });
    });
  }

  /**
   * Tasks that cannot start yet, with the deps they are waiting on (any
   * dependency that is not `done`). Callers narrow to failed/cancelled deps
   * when they need permanently-blocked tasks.
   */
  blockedSet(): readonly { taskId: string; waitingOn: readonly string[] }[] {
    const result: { taskId: string; waitingOn: string[] }[] = [];
    for (const id of this.topoOrder()) {
      const task = this.tasks.get(id) as Task;
      if (task.status !== "pending" && task.status !== "ready") continue;
      const waitingOn = task.deps.filter((dep) => {
        const d = this.tasks.get(dep);
        return d === undefined || d.status !== "done";
      });
      if (waitingOn.length > 0) result.push({ taskId: id, waitingOn });
    }
    return result;
  }

  /**
   * Heaviest remaining path from any unfinished task to a task with no
   * unfinished dependents, by weight. Deterministic tie-break on seq.
   */
  criticalPath(): readonly string[] {
    const order = [...this.topoOrder()].reverse();
    const best = new Map<string, { weight: number; next: string | null }>();
    for (const id of order) {
      const task = this.tasks.get(id) as Task;
      if (task.status === "done" || task.status === "cancelled") {
        best.set(id, { weight: 0, next: null });
        continue;
      }
      let bestNext: string | null = null;
      let bestWeight = -1;
      for (const dependent of this.dependents(id)) {
        const depTask = this.tasks.get(dependent) as Task;
        if (depTask.status === "done" || depTask.status === "cancelled") continue;
        const entry = best.get(dependent);
        if (entry && entry.weight > bestWeight) {
          bestWeight = entry.weight;
          bestNext = dependent;
        }
      }
      best.set(id, { weight: task.weight + Math.max(0, bestWeight), next: bestNext });
    }
    let start: string | null = null;
    let startWeight = -1;
    for (const id of [...this.topoOrder()]) {
      const entry = best.get(id);
      if (!entry) continue;
      const task = this.tasks.get(id) as Task;
      if (task.status === "done" || task.status === "cancelled") continue;
      if (entry.weight > startWeight) {
        startWeight = entry.weight;
        start = id;
      }
    }
    if (start === null || startWeight <= 0) return [];
    const path: string[] = [];
    let cursor: string | null = start;
    while (cursor !== null) {
      path.push(cursor);
      cursor = (best.get(cursor) as { next: string | null }).next;
    }
    return path;
  }

  private dependents(id: string): string[] {
    const result: string[] = [];
    for (const task of this.all()) {
      if (task.deps.includes(id)) result.push(task.id);
    }
    return result;
  }

  setStatus(id: string, status: TaskStatus): void {
    this.get(id).status = status;
  }
}
