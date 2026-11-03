export type TaskStatus =
  | "pending"
  | "ready"
  | "in_progress"
  | "done"
  | "failed"
  | "cancelled";

export interface Task {
  readonly id: string;
  readonly missionId: string;
  readonly title: string;
  readonly detail: string;
  readonly weight: number;
  deps: string[];
  status: TaskStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  readonly seq: number;
}

export interface Mission {
  readonly id: string;
  readonly goal: string;
  readonly createdAt: string;
  closed: boolean;
  closedAt?: string;
  readonly seq: number;
}

export type PlanRecord =
  | { readonly kind: "mission"; readonly mission: Mission; readonly seq: number }
  | { readonly kind: "task"; readonly task: Task; readonly seq: number }
  | {
      readonly kind: "task-update";
      readonly taskId: string;
      readonly missionId: string;
      readonly status: TaskStatus;
      readonly attempts: number;
      readonly note: string;
      readonly at: string;
      readonly seq: number;
    }
  | {
      readonly kind: "task-dep";
      readonly taskId: string;
      readonly depId: string;
      readonly at: string;
      readonly seq: number;
    }
  | {
      readonly kind: "mission-close";
      readonly missionId: string;
      readonly outcome: "complete" | "abandoned";
      readonly at: string;
      readonly seq: number;
    };

export interface ReadyEntry {
  readonly taskId: string;
  readonly title: string;
  readonly weight: number;
}

export interface ProgressReport {
  readonly missionId: string;
  readonly goal: string;
  readonly totalWeight: number;
  readonly doneWeight: number;
  readonly ratio: number;
  readonly counts: Record<TaskStatus, number>;
  readonly ready: readonly ReadyEntry[];
  readonly blocked: readonly { taskId: string; waitingOn: readonly string[] }[];
  readonly failed: readonly string[];
  readonly criticalPath: readonly string[];
  readonly closed: boolean;
}

export interface PlanErrorShape {
  readonly code: string;
  readonly message: string;
}

export class PlanError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = 3) {
    super(message);
    this.name = "PlanError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class StoreError extends PlanError {
  readonly file?: string | undefined;
  readonly line?: number | undefined;

  constructor(code: string, message: string, file?: string, line?: number) {
    super(code, message, 4);
    this.name = "StoreError";
    this.file = file;
    this.line = line;
  }
}

export const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "ready",
  "in_progress",
  "done",
  "failed",
  "cancelled",
];

export function isTaskStatus(value: unknown): value is TaskStatus {
  return (
    typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value)
  );
}
