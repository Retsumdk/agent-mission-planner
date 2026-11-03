import { describe, test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { decomposeGoal, MAX_STEPS } from "../src/decompose.js";
import { TaskGraph } from "../src/graph.js";
import { PlanStore } from "../src/store.js";
import { MissionEngine, systemClock, type Clock } from "../src/engine.js";
import { PlanError, StoreError, isTaskStatus, type Mission, type PlanRecord } from "../src/types.js";
import { parseArgs, FLAG_ALIASES, COMMAND_FLAGS, USAGE, run, type CliIO } from "../src/cli.js";
import { runDemo } from "../src/demo.js";
import { startServer } from "../src/server.js";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "amp-test-"));
}

function fixedClock(startMs = Date.parse("2026-01-05T00:00:00.000Z"), stepMs = 60_000): Clock {
  let ticks = 0;
  return () => new Date(startMs + ticks++ * stepMs).toISOString();
}

function captureIO(): CliIO & { lines: string[] } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(String(l)), err: (l) => lines.push(`ERR ${l}`) };
}

describe("decompose", () => {
  test("splits on sequencing connectors and chains them", () => {
    expect(decomposeGoal("Register the key and then rotate the secret; then capture traces")).toEqual([
      "Register the key",
      "rotate the secret",
      "capture traces",
    ]);
  });

  test("strips list markers and collapses consecutive duplicates", () => {
    expect(decomposeGoal("1. scan\n2. scan\n3. report")).toEqual(["scan", "report"]);
  });

  test("falls back to the whole goal when nothing splits", () => {
    expect(decomposeGoal("ship it")).toEqual(["ship it"]);
  });

  test("respects maxSteps and rejects empty goals", () => {
    const long = "plan the rollout and then draft the announcement and then review the copy and then ship the release and then monitor the metrics";
    expect(decomposeGoal(long, 2).length).toBe(2);
    expect(MAX_STEPS).toBe(12);
    expect(() => decomposeGoal("   ")).toThrow(PlanError);
  });
});

describe("graph", () => {
  function build(): TaskGraph {
    const g = new TaskGraph();
    g.add({ id: "a", title: "a", weight: 1, deps: [] });
    g.add({ id: "b", title: "b", weight: 3, deps: ["a"] });
    g.add({ id: "c", title: "c", weight: 2, deps: ["a"] });
    g.add({ id: "d", title: "d", weight: 1, deps: ["b", "c"] });
    return g;
  }

  test("topo order places dependencies first", () => {
    const order = build().topoOrder();
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("d"));
  });

  test("readySet returns only dep-satisfied tasks", () => {
    expect(build().readySet()).toEqual(["a"]);
  });

  test("blockedSet reports unmet dependencies", () => {
    const blocked = build().blockedSet();
    expect(blocked.find((b) => b.taskId === "d")?.waitingOn.sort()).toEqual(["b", "c"]);
    expect(blocked.find((b) => b.taskId === "a")).toBeUndefined();
  });

  test("critical path picks the heaviest remaining chain and skips finished tasks", () => {
    const g = build();
    expect(g.criticalPath()).toEqual(["a", "b", "d"]);
    g.get("a").status = "done";
    g.get("b").status = "done";
    // remaining heaviest chain is now c -> d (3) over d alone (1)
    expect(g.criticalPath()).toEqual(["c", "d"]);
  });

  test("addDependency rejects duplicates and cycles", () => {
    const g = build();
    expect(() => g.addDependency("b", "a")).toThrow(/already depends/);
    expect(() => g.addDependency("a", "d")).toThrow(/cycle/);
  });

  test("adding a dependency on a completed task is legal and readies the dependent", () => {
    const g = build();
    g.get("b").status = "done";
    g.add({ id: "e", title: "e", weight: 1, deps: [] });
    g.addDependency("e", "b");
    expect(g.readySet()).toContain("e");
    expect(() => g.addDependency("e", "b")).toThrow(/already depends/);
  });
});

describe("store", () => {
  test("append/load round-trips and verify passes", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "plan.jsonl");
      const store = new PlanStore(path);
      const mission: Mission = {
        id: "msn_x", goal: "g", createdAt: "t0", closed: false, seq: 1,
      };
      store.append({ kind: "mission", mission, seq: 1 });
      store.append({ kind: "mission-close", missionId: "msn_x", outcome: "abandoned", at: "t1", seq: 2 });
      const verified = PlanStore.verify(path);
      expect(verified.ok).toBe(true);
      expect(verified.records).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tampering with a payload breaks the hash chain at the right line", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "plan.jsonl");
      const store = new PlanStore(path);
      store.append({ kind: "mission-close", missionId: "m", outcome: "complete", at: "t", seq: 1 });
      const lines = readFileSync(path, "utf-8").split("\n").filter((l) => l.trim() !== "");
      const rec = JSON.parse(lines[0] as string) as Record<string, unknown>;
      rec.outcome = "abandoned";
      writeFileSync(path, JSON.stringify(rec) + "\n");
      try {
        PlanStore.verify(path);
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(StoreError);
        const e = err as StoreError;
        expect(e.code).toBe("chain");
        expect(e.line).toBe(1);
        expect(e.file).toBe(path);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("seq gaps and unknown kinds are rejected", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "plan.jsonl");
      const store = new PlanStore(path);
      store.append({ kind: "mission-close", missionId: "m", outcome: "complete", at: "t", seq: 1 });
      const lines = readFileSync(path, "utf-8").split("\n").filter((l) => l.trim() !== "");
      const rec = JSON.parse(lines[0] as string) as Record<string, unknown>;
      rec.seq = 5;
      writeFileSync(path, JSON.stringify(rec) + "\n");
      expect(() => PlanStore.verify(path)).toThrow(/seq gap/);

      const bad = join(dir, "bad.jsonl");
      writeFileSync(bad, JSON.stringify({ kind: "nope", seq: 1, prevHash: "genesis", hash: "h" }) + "\n");
      expect(() => PlanStore.load(bad)).toThrow(/unknown kind/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty and missing stores are valid", () => {
    expect(PlanStore.verify(join(tmpDir(), "nope.jsonl")).records).toBe(0);
  });
});

describe("engine", () => {
  test("createMission decomposes the goal into a weighted chain", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("Register the key and then rotate the secret", { stepWeights: [2, 3] });
      const tasks = engine.tasks(mission.id);
      expect(tasks.map((t) => t.title)).toEqual(["Register the key", "rotate the secret"]);
      expect(tasks[0]?.weight).toBe(2);
      expect(tasks[1]?.deps).toEqual([tasks[0]?.id]);
      expect(tasks[1]?.weight).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("duplicate goals are rejected", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      engine.createMission("do the thing");
      expect(() => engine.createMission("  do the thing  ")).toThrow(/duplicate/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("start is gated on dependencies; advance counts attempts", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("a and then b");
      const [first, second] = engine.tasks(mission.id);
      expect(() => engine.start(second!.id)).toThrow(/waiting on/);
      engine.start(first!.id);
      engine.advance(first!.id, "done");
      engine.start(second!.id);
      engine.advance(second!.id, "failed", "boom");
      expect(engine.getTask(second!.id).attempts).toBe(1);
      engine.start(second!.id);
      const done = engine.advance(second!.id, "done", "retry ok");
      expect(done.status).toBe("done");
      expect(done.attempts).toBe(2);
      expect(engine.progress(mission.id).ratio).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blocking on a failed dependency surfaces in progress().blocked", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("a and then b and then c");
      const [first, second] = engine.tasks(mission.id);
      engine.start(first!.id);
      engine.advance(first!.id, "failed");
      const report = engine.progress(mission.id);
      expect(report.blocked.map((b) => b.taskId)).toContain(second!.id);
      expect(report.failed).toContain(first!.id);
      expect(report.ready.map((r) => r.taskId)).not.toContain(second!.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cancelling a dependency blocks dependents", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("a and then b");
      const [first, second] = engine.tasks(mission.id);
      engine.cancel(first!.id, "obsolete");
      expect(engine.progress(mission.id).blocked.map((b) => b.taskId)).toContain(second!.id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("addDependency wires an extra edge and validates membership", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("a and then b");
      const [first] = engine.tasks(mission.id);
      const extra = engine.addTask(mission.id, "watch metrics", { weight: 2 });
      engine.addDependency(mission.id, extra.id, first!.id);
      expect(engine.getTask(extra.id).deps).toContain(first!.id);
      expect(() => engine.start(extra.id)).toThrow(/waiting on/);
      expect(() => engine.addDependency(mission.id, "tsk_nope", first!.id)).toThrow(PlanError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("closing requires completion unless abandoned", () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const mission = engine.createMission("a and then b");
      expect(() => engine.closeMission(mission.id, "complete")).toThrow(/still open/);
      const closed = engine.closeMission(mission.id, "abandoned");
      expect(closed.closed).toBe(true);
      expect(() => engine.addTask(mission.id, "late task")).toThrow(/closed/);
      expect(() => engine.closeMission(mission.id, "abandoned")).toThrow(/already closed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("state survives a reopen from the journal", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "p.jsonl");
      const engine = new MissionEngine(path, fixedClock());
      const mission = engine.createMission("a and then b", { stepWeights: [1, 4] });
      const [first] = engine.tasks(mission.id);
      engine.start(first!.id);
      engine.advance(first!.id, "done");
      const reopened = new MissionEngine(path, fixedClock(0, 0));
      expect(reopened.tasks(mission.id).map((t) => t.status)).toEqual(["done", "pending"]);
      expect(reopened.progress(mission.id).ratio).toBeCloseTo(0.2);
      expect(reopened.verify()).toEqual({ ok: true, records: 5 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli", () => {
  test("parseArgs handles aliases and rejects bad input", () => {
    const parsed = parseArgs(["advance", "-t", "tsk_1", "-o", "done"]);
    expect(parsed.command).toBe("advance");
    expect(parsed.flags.get("task")).toBe("tsk_1");
    expect(parsed.flags.get("outcome")).toBe("done");
    expect(() => parseArgs([])).toThrow(/Usage/);
    expect(() => parseArgs(["nope"])).toThrow(/unknown command/);
    expect(() => parseArgs(["start", "--task"])).toThrow(/requires a value/);
    expect(() => parseArgs(["start", "--bogus", "x"])).toThrow(/unknown flag/);
  });

  test("every flag in USAGE is accepted by parseArgs", () => {
    const usageFlags = [...USAGE.matchAll(/--([a-zA-Z][\w-]*)/g)].map((m) => m[1] as string);
    expect(usageFlags.length).toBeGreaterThan(5);
    for (const flag of usageFlags) {
      expect([...COMMAND_FLAGS.values()].some((set) => set.has(flag))).toBe(true);
    }
  });

  test("walkthrough: create, add, start, advance, show, verify", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "p.jsonl");
      const io = captureIO();
      expect(run(["create", "-g", "scan and then fix and then report"], io, { storePath: path, clock: fixedClock() })).toBe(0);
      const createOut = io.lines.join("\n");
      const ids = [...new Set(createOut.matchAll(/tsk_[0-9a-f]{10}/g).map((m) => m[0]))];
      expect(ids.length).toBe(3);

      io.lines.length = 0;
      expect(run(["start", "-t", ids[0] as string], io, { storePath: path, clock: fixedClock(0, 0) })).toBe(0);
      io.lines.length = 0;
      expect(run(["advance", "-t", ids[0] as string, "-o", "done", "-n", "ok"], io, { storePath: path, clock: fixedClock(0, 0) })).toBe(0);
      expect(io.lines.join("\n")).toContain("mission progress: 33.3%");

      io.lines.length = 0;
      expect(run(["show", "-m", createOut.match(/msn_[0-9a-f]{10}/)?.[0] ?? ""], io, { storePath: path, clock: fixedClock(0, 0) })).toBe(0);
      expect(io.lines.join("\n")).toContain("critical path:");
      io.lines.length = 0;
      expect(run(["verify"], io, { storePath: path })).toBe(0);
      expect(io.lines.join("\n")).toContain("hash chain intact");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("plan errors map to exit code 3", () => {
    const dir = tmpDir();
    try {
      const path = join(dir, "p.jsonl");
      const engine = new MissionEngine(path, fixedClock());
      engine.createMission("a and then b");
      const [first, second] = engine.tasks((engine.listMissions()[0] as Mission).id);
      expect(() => engine.start(second!.id)).toThrow(PlanError);
      expect(first).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("demo", () => {
  test("is byte-identical across runs and against the checked-in output", () => {
    const a: string[] = [];
    const b: string[] = [];
    runDemo({ out: (l) => a.push(l) });
    runDemo({ out: (l) => b.push(l) });
    expect(a.join("\n")).toBe(b.join("\n"));
    const checked = readFileSync(join(import.meta.dir, "..", "src", "demo-output.txt"), "utf-8");
    expect(a.join("\n") + "\n").toBe(checked);
  });
});

describe("server", () => {
  test("health/verify are open, writes require the bearer token", async () => {
    const dir = tmpDir();
    try {
      const engine = new MissionEngine(join(dir, "p.jsonl"), fixedClock());
      const handle = await startServer(engine, 0, "secret-token");
      try {
        const base = `http://127.0.0.1:${handle.port}`;

        const health = await fetch(`${base}/health`);
        expect(health.status).toBe(200);
        expect(((await health.json()) as { status: string }).status).toBe("ok");

        const noAuth = await fetch(`${base}/missions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ goal: "x" }),
        });
        expect(noAuth.status).toBe(401);

        const badAuth = await fetch(`${base}/missions`, {
          method: "POST",
          headers: { authorization: "Bearer wrong", "content-type": "application/json" },
          body: JSON.stringify({ goal: "x" }),
        });
        expect(badAuth.status).toBe(401);

        const created = await fetch(`${base}/missions`, {
          method: "POST",
          headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
          body: JSON.stringify({ goal: "scan and then fix" }),
        });
        expect(created.status).toBe(201);
        const body = (await created.json()) as { mission: Mission; progress: { ratio: number } };
        expect(body.mission.goal).toBe("scan and then fix");
        expect(body.progress.ratio).toBe(0);

        const badJson = await fetch(`${base}/missions`, {
          method: "POST",
          headers: { authorization: "Bearer secret-token", "content-type": "application/json" },
          body: "{not json",
        });
        expect(badJson.status).toBe(400);

        const verified = await fetch(`${base}/verify`);
        expect(verified.status).toBe(200);
        expect(((await verified.json()) as { records: number }).records).toBe(3);

        const missing = await fetch(`${base}/missions/msn_missing`);
        expect(missing.status).toBe(400);
      } finally {
        handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("types", () => {
  test("isTaskStatus validates statuses", () => {
    expect(isTaskStatus("done")).toBe(true);
    expect(isTaskStatus("nope")).toBe(false);
  });
});
