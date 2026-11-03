import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { MissionEngine, systemClock, type Clock, type MissionSummary } from "./engine.js";
import type { ProgressReport, Task } from "./types.js";

const BASE_MS = Date.parse("2026-01-05T00:00:00.000Z");
const STEP_MS = 60 * 60 * 1000;

function demoClock(): Clock {
  let ticks = 0;
  return () => new Date(BASE_MS + ticks++ * STEP_MS).toISOString();
}

function line(label: string, value: string | number): string {
  return `${label.padEnd(22)}${value}`;
}

function printMission(io: { out: (line: string) => void }, summary: MissionSummary): void {
  io.out(line("mission", summary.id));
  io.out(line("goal", summary.goal));
  io.out(line("tasks", summary.tasks));
  io.out(line("progress", `${(summary.progress * 100).toFixed(1)}%`));
}

function printProgress(io: { out: (line: string) => void }, p: ProgressReport): void {
  io.out(line("mission", p.missionId));
  io.out(line("weight", `${p.doneWeight}/${p.totalWeight} done (${(p.ratio * 100).toFixed(1)}%)`));
  io.out(line("counts", JSON.stringify(p.counts)));
  io.out(line("ready", p.ready.map((r) => r.taskId).join(", ")));
  io.out(line("criticalPath", p.criticalPath.join(" -> ") || "(none)"));
  io.out(line("blocked", p.blocked.map((b) => `${b.taskId} <- ${b.waitingOn.join(",")}`).join("; ") || "(none)"));
  io.out(line("failed", p.failed.join(", ") || "(none)"));
}

function printTask(io: { out: (line: string) => void }, task: Task): void {
  io.out(line("task", task.id));
  io.out(line("title", task.title));
  io.out(line("status", task.status));
  io.out(line("attempts", task.attempts));
  io.out(line("updatedAt", task.updatedAt));
}

/**
 * Deterministic walkthrough of the full lifecycle. The clock is fixed and
 * every ID is derived from content + sequence, so the output is
 * byte-identical across runs (enforced by src/demo-output.txt and the CI
 * demo-diff step).
 */
export function runDemo(io: { out: (line: string) => void }, storePath?: string): number {
  const owned = storePath === undefined;
  const dir = mkdtempSync(join(tmpdir(), "amp-demo-"));
  const path = storePath ?? join(dir, "demo-plan.jsonl");
  try {
    const engine = new MissionEngine(path, demoClock());
    io.out("=== amp demo ===");
    io.out("-- create mission (goal decomposed into a weighted chain) --");
    const mission = engine.createMission(
      "Register the sandbox key and then rotate the stale secret; then capture failing traces",
      { stepWeights: [1, 2, 1] },
    );
    printMission(io, {
      ...mission,
      tasks: engine.tasks(mission.id).length,
      progress: 0,
    });
    const tasks = engine.tasks(mission.id);
    for (const task of tasks) {
      io.out(`  ${task.id}  w=${task.weight}  deps=[${task.deps.join(",")}]  ${task.title}`);
    }
    const first = tasks[0] as Task;
    const second = tasks[1] as Task;
    io.out("");
    io.out("-- add an extra task and wire its dependency --");
    const traces = engine.addTask(mission.id, "Capture failing webhook traces for 24h", { weight: 2 });
    engine.addDependency(mission.id, traces.id, first.id);
    io.out(line("added", traces.id));
    io.out(line("dependency", `${traces.id} -> ${first.id}`));
    io.out("");
    io.out("-- progress before any work --");
    printProgress(io, engine.progress(mission.id));
    io.out("");
    io.out("-- start + complete the first task --");
    engine.start(first.id);
    printTask(io, engine.advance(first.id, "done", "investigated: unsigned retries from stale secret"));
    io.out("");
    io.out("-- second task fails once, then succeeds on retry --");
    engine.start(second.id);
    printTask(io, engine.advance(second.id, "failed", "sandbox rejects test key"));
    engine.start(second.id);
    printTask(io, engine.advance(second.id, "done", "rotated sandbox key"));
    io.out("");
    io.out("-- progress after two completions --");
    printProgress(io, engine.progress(mission.id));
    io.out("");
    io.out("-- journal integrity --");
    const verified = engine.verify();
    io.out(line("verify", `ok (${verified.records} records)`));
    io.out("=== end demo ===");
    return 0;
  } finally {
    if (owned) rmSync(dir, { recursive: true, force: true });
  }
}
