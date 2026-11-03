import { createHash } from "crypto";
import { appendFileSync, existsSync, readFileSync } from "fs";
import { isTaskStatus, StoreError } from "./types.js";
import type { PlanRecord } from "./types.js";

/**
 * Append-only JSONL store with a SHA-256 hash chain.
 *
 * Every record carries `prevHash` (the hash of the record before it) and
 * `hash` (SHA-256 over the canonical record payload). Any mutation of the
 * file breaks the chain and `verify()` pinpoints the offending line.
 */

const GENESIS = "genesis";

interface Chained {
  readonly prevHash: string;
  readonly hash: string;
}

export type ChainedRecord = PlanRecord & Chained;

const RECORD_KINDS = ["mission", "task", "task-update", "task-dep", "mission-close"] as const;

function canonical(value: unknown): string {
  return JSON.stringify(value);
}

function hashRecord(record: PlanRecord): string {
  return createHash("sha256").update(canonical(record)).digest("hex");
}

export class PlanStore {
  private readonly filePath: string;
  private chainHead = GENESIS;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  get path(): string {
    return this.filePath;
  }

  append(record: PlanRecord): ChainedRecord {
    if (RECORD_KINDS.includes(record.kind) === false) {
      throw new StoreError("shape", `unknown record kind ${String(record.kind)}`);
    }
    const prevHash = this.chainHead;
    const hash = hashRecord(record);
    const full = { ...record, prevHash, hash } as ChainedRecord;
    appendFileSync(this.filePath, canonical(full) + "\n", "utf-8");
    this.chainHead = hash;
    return full;
  }

  /**
   * Replays the journal, verifying the chain and every record's shape.
   * Returns the records in order. Throws StoreError with file:line on any
   * corruption.
   */
  static load(filePath: string): readonly ChainedRecord[] {
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, "utf-8").split("\n");
    let expectedPrev = GENESIS;
    const out: ChainedRecord[] = [];
    let lastSeq = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === undefined || line.trim() === "") continue;
      const lineNo = i + 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        throw new StoreError(
          "corrupt",
          `line ${lineNo}: invalid JSON (${(err as Error).message})`,
          filePath,
          lineNo,
        );
      }
      const rec = parsed as ChainedRecord;
      assertRecord(rec, filePath, lineNo);
      if (rec.prevHash !== expectedPrev) {
        throw new StoreError("chain", `line ${lineNo}: hash chain broken`, filePath, lineNo);
      }
      if (rec.seq !== lastSeq + 1) {
        throw new StoreError(
          "seq",
          `line ${lineNo}: seq gap (expected ${lastSeq + 1}, got ${rec.seq})`,
          filePath,
          lineNo,
        );
      }
      const { prevHash: _p, hash: _h, ...payload } = rec;
      const recomputed = hashRecord(payload as PlanRecord);
      if (recomputed !== rec.hash) {
        throw new StoreError("chain", `line ${lineNo}: hash mismatch`, filePath, lineNo);
      }
      lastSeq = rec.seq;
      expectedPrev = rec.hash;
      out.push(rec);
    }
    return out;
  }

  static verify(filePath: string): { ok: true; records: number } {
    const records = PlanStore.load(filePath);
    return { ok: true, records: records.length };
  }

  /**
   * Instance replay: verifies the journal from disk and positions the append
   * head at the last record, so appends made after a reopen extend the
   * existing hash chain instead of forking from genesis.
   */
  load(): readonly ChainedRecord[] {
    const records = PlanStore.load(this.filePath);
    const last = records[records.length - 1];
    if (last !== undefined) this.chainHead = last.hash;
    return records;
  }
}

function assertString(v: unknown, where: string): string {
  if (typeof v !== "string") throw new StoreError("shape", `${where} must be a string`);
  return v;
}

function assertNumber(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new StoreError("shape", `${where} must be a finite number`);
  }
  return v;
}

function assertRecord(rec: ChainedRecord, file: string, lineNo: number): void {
  const fail = (msg: string): never => {
    throw new StoreError("shape", `line ${lineNo}: ${msg}`, file, lineNo);
  };
  if (!(RECORD_KINDS as readonly string[]).includes(rec.kind)) fail(`unknown kind ${String(rec.kind)}`);
  if (typeof rec.prevHash !== "string" || typeof rec.hash !== "string") fail("missing chain fields");
  if (typeof rec.seq !== "number") fail("missing seq");
  if (rec.kind === "mission") {
    const m = rec.mission;
    if (typeof m !== "object" || m === null) fail("mission missing");
    const mm = m as unknown as Record<string, unknown>;
    assertString(mm.id, "mission.id");
    assertString(mm.goal, "mission.goal");
    assertString(mm.createdAt, "mission.createdAt");
    if (typeof mm.closed !== "boolean") fail("mission.closed must be boolean");
    if (mm.closed === true && mm.closedAt === undefined) fail("closed mission missing closedAt");
  } else if (rec.kind === "task") {
    const t = rec.task;
    if (typeof t !== "object" || t === null) fail("task missing");
    const tt = t as unknown as Record<string, unknown>;
    assertString(tt.id, "task.id");
    assertString(tt.missionId, "task.missionId");
    assertString(tt.title, "task.title");
    assertString(tt.detail, "task.detail");
    assertNumber(tt.weight, "task.weight");
    assertNumber(tt.seq, "task.seq");
    if (!Array.isArray(tt.deps)) fail("task.deps must be an array");
    for (const d of tt.deps as string[]) assertString(d, "task.deps[]");
    if (!isTaskStatus(tt.status)) fail(`invalid task status ${String(tt.status)}`);
  } else if (rec.kind === "task-update") {
    assertString(rec.taskId, "task-update.taskId");
    assertString(rec.missionId, "task-update.missionId");
    if (!isTaskStatus(rec.status)) fail(`invalid task status ${rec.status}`);
    assertNumber(rec.attempts, "task-update.attempts");
    assertString(rec.note, "task-update.note");
    assertString(rec.at, "task-update.at");
  } else if (rec.kind === "task-dep") {
    assertString(rec.taskId, "task-dep.taskId");
    assertString(rec.depId, "task-dep.depId");
    assertString(rec.at, "task-dep.at");
  } else {
    assertString(rec.missionId, "mission-close.missionId");
    if (rec.outcome !== "complete" && rec.outcome !== "abandoned") {
      fail("mission-close.outcome invalid");
    }
    assertString(rec.at, "mission-close.at");
  }
}
