# agent-mission-planner

Deterministic mission planning for autonomous agents: decompose a goal into a
task DAG, track weighted progress, and keep a tamper-evident journal — with
zero runtime dependencies.

## The problem

Agents that execute multi-step work lose track of *what is next* and *why it
is stuck*. Frameworks answer with queues, databases, and LLM-planned plans —
heavy machinery that is non-deterministic (the same goal decomposes
differently on every run, so tests flake) and opaque (progress is "7/10 tasks"
with no notion of *importance*). When something goes wrong you cannot answer:
which failure is blocking the mission? What is the heaviest remaining chain?
Has anyone edited the plan behind my back?

## The solution

`agent-mission-planner` is a small, auditable planning core:

- **Deterministic decomposition** — the same goal text always produces the
  same ordered steps (split on `and then` / `then` / `;` / newlines). No
  model calls, no randomness, so plans are testable.
- **Dependency DAG** — cycle-checked edges; `ready` is computed, never guessed.
- **Weighted progress** — tasks carry weights, so "60% done" reflects
  importance, not task count.
- **Critical path** — the heaviest remaining chain of unfinished work, so an
  operator knows what actually matters next.
- **Hash-chained journal** — every mutation is an append-only JSONL record in
  a SHA-256 chain. Any edit to the file is detected and pinpointed to a line.

## How it works

```
goal text ──decompose──> chained tasks ──add-task/add-dep──> task DAG
                                   │
                     start/advance/cancel (attempt tracking)
                                   │
                    append-only JSONL journal (SHA-256 chain)
                                   │
        progress(): ready set · blockers · critical path · ratio
```

A mission is created from a goal string. Each decomposed step becomes a task
chained to the previous one (a linear pipeline you can then rewire with
`add-dep`). Tasks move `pending → in_progress → done | failed | cancelled`;
failed tasks can be retried (`start` again) and `advance` counts attempts.
Progress and readiness are derived from the DAG on demand — nothing to
recompute or cache.

The journal is the source of truth: reopening the store replays every record,
verifies the chain, and resumes with the append head at the last record. The
HTTP server exposes the same engine over `fetch`-able endpoints; writes
require a bearer token when `AMP_TOKEN` is set.

## Getting started

**Node 20+ (installs from this repo, builds via `prepare`):**

```bash
npm install github:Retsumdk/agent-mission-planner
```

**Or Bun:**

```bash
bun add github:Retsumdk/agent-mission-planner
bun pm trust agent-mission-planner   # Bun blocks install scripts by default
```

**Or clone and run:**

```bash
git clone https://github.com/Retsumdk/agent-mission-planner.git
cd agent-mission-planner
bun install
bun run build   # emits dist/
bun test        # 29 tests
```

## Library example

```ts
import { MissionEngine } from "agent-mission-planner";

const engine = new MissionEngine("./plan.jsonl");
const mission = engine.createMission(
  "Register the sandbox key and then rotate the stale secret",
  { stepWeights: [1, 2] },               // weights follow the steps
);

const tasks = engine.tasks(mission.id);
engine.start(tasks[0]!.id);
engine.advance(tasks[0]!.id, "done");

const p = engine.progress(mission.id);
console.log(p.ratio);          // 0.3333333333333333
console.log(p.ready.map((t) => t.title)); // [ 'rotate the stale secret' ]
console.log(p.criticalPath);   // [ 'tsk_<id-second>' ]
engine.verify();               // { ok: true, records: 4 }
```

## CLI walkthrough

The `amp` CLI drives the same engine against a journal file
(`AMP_STORE` or `./plan.jsonl`):

```console
$ amp create --goal "Scan the drives and then patch the CVEs and then write the report"
mission msn_32faf74e23
goal: Scan the drives and then patch the CVEs and then write the report
tsk_ea29352793  [pending] w=1 attempts=0  Scan the drives
tsk_1814f166e2  [pending] w=1 attempts=0 deps=[tsk_ea29352793]  patch the CVEs
tsk_1a981be189  [pending] w=1 attempts=0 deps=[tsk_1814f166e2]  write the report

$ amp start --task tsk_ea29352793
task tsk_ea29352793 is now in_progress

$ amp advance --task tsk_ea29352793 --outcome done --note "found nothing"
task tsk_ea29352793 -> done (attempt 1)
mission progress: 33.3%

$ amp show --mission msn_32faf74e23
mission msn_32faf74e23 (open)
goal: Scan the drives and then patch the CVEs and then write the report
...
ready now:
  tsk_1814f166e2  w=1  patch the CVEs
critical path: tsk_1814f166e2 -> tsk_1a981be189

$ amp verify
journal ok: 5 records, hash chain intact
```

`amp demo` prints a full deterministic walkthrough (byte-identical output is
enforced by `src/demo-output.txt` and CI). `amp serve --port 8791` starts the
HTTP control surface. Exit codes: `0` ok · `2` usage · `3` plan error ·
`4` journal error.

## HTTP API

| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/health` | none | `503 {status:"degraded"}` when `AMP_TOKEN` unset, else `{status:"ok"}` |
| GET | `/missions` | none | All missions with task counts and progress |
| GET | `/missions/:id` | none | Mission + tasks + full progress report |
| GET | `/verify` | none | Journal hash-chain check |
| POST | `/missions` | bearer | `{goal, weights?}` → decompose + materialize (201) |
| POST | `/tasks` | bearer | `{missionId, title, detail?, weight?, deps?}` (201) |
| POST | `/tasks/:id/add-dep` | bearer | `{depId}`; cycle/duplicate checked (400 on error) |
| POST | `/tasks/:id/start` | bearer | Gated on unmet dependencies (400 `not-ready`) |
| POST | `/tasks/:id/advance` | bearer | `{"outcome":"done"\|"failed", "note"?}` |
| POST | `/tasks/:id/cancel` | bearer | `{note?}` |
| POST | `/missions/:id/close` | bearer | `{"outcome":"complete"\|"abandoned"}` |

```console
$ AMP_TOKEN=s3cret amp serve --port 8791 &
$ curl -s localhost:8791/health
{ "status": "ok", "token": true }
$ curl -s -X POST localhost:8791/missions \
    -H "authorization: Bearer s3cret" -H "content-type: application/json" \
    -d '{"goal":"Register the key and then rotate the secret"}'
```

## Journal integrity

Records are SHA-256 chained (`prevHash` → `hash`). Tampering is detected and
located:

```console
$ amp verify
journal ok: 5 records, hash chain intact
$ # flip a field in line 2 of the journal…
$ amp verify
amp: line 2: hash mismatch        # exit code 4
```

`PlanStore.verify(path)` / `engine.verify()` expose the same check to the
library and `/verify` to the HTTP surface.

## Scope

This is a planning core, not a scheduler: it does not execute tasks, call
models, or manage workers — pair it with whatever executes work. The journal
is append-only JSONL; compaction is a deliberate non-feature (the chain is the
audit log). Decomposition is lexical and deterministic; use an LLM upstream if
you need semantic planning, then feed the steps in as a mission.

## License

[MIT](LICENSE)
