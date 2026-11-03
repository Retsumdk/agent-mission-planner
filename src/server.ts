import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { timingSafeEqual } from "crypto";
import { MissionEngine } from "./engine.js";
import { PlanError } from "./types.js";

export interface ServerHandle {
  readonly port: number;
  close(): void;
}

const MAX_BODY_BYTES = 1_000_000;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (token === undefined) return false;
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") && safeEqual(header.slice(7), token);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2) + "\n";
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new PlanError("body-too-large", "request body exceeds 1MB", 5));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(chunks.join("")));
    req.on("error", reject);
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  engine: MissionEngine,
  token: string | undefined,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (path === "/health" && method === "GET") {
    if (token === undefined) {
      send(res, 503, { status: "degraded", reason: "AMP_TOKEN not set; write endpoints disabled" });
      return;
    }
    send(res, 200, { status: "ok", token: true });
    return;
  }

  if (method === "GET") {
    if (path === "/missions") {
      send(res, 200, { missions: engine.listMissions() });
      return;
    }
    const missionMatch = /^\/missions\/([^/]+)$/.exec(path);
    if (missionMatch) {
      const id = decodeURIComponent(missionMatch[1] as string);
      const mission = engine.mission(id);
      send(res, 200, { mission, tasks: engine.tasks(id), progress: engine.progress(id) });
      return;
    }
    if (path === "/verify") {
      send(res, 200, engine.verify());
      return;
    }
  }

  if (method === "POST") {
    if (!authorized(req, token)) {
      send(res, 401, { error: "unauthorized" });
      return;
    }
    let body: Record<string, unknown> = {};
    const raw = await readBody(req);
    if (raw.trim().length > 0) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        send(res, 400, { error: "invalid JSON body" });
        return;
      }
    }

    if (path === "/missions") {
      const goal = typeof body.goal === "string" ? body.goal : "";
      const weights = Array.isArray(body.weights)
        ? body.weights.map((w) => (typeof w === "number" ? w : NaN))
        : undefined;
      const mission = engine.createMission(goal, weights ? { stepWeights: weights } : {});
      send(res, 201, { mission, tasks: engine.tasks(mission.id), progress: engine.progress(mission.id) });
      return;
    }
    const closeMatch = /^\/missions\/([^/]+)\/close$/.exec(path);
    if (closeMatch) {
      const id = decodeURIComponent(closeMatch[1] as string);
      const outcome = body.outcome === "abandoned" ? "abandoned" : body.outcome === "complete" ? "complete" : "";
      if (outcome === "") {
        send(res, 400, { error: 'body must be {"outcome":"complete"|"abandoned"}' });
        return;
      }
      const mission = engine.closeMission(id, outcome);
      send(res, 200, { mission });
      return;
    }
    if (path === "/tasks") {
      const missionId = typeof body.missionId === "string" ? body.missionId : "";
      const title = typeof body.title === "string" ? body.title : "";
      const detail = typeof body.detail === "string" ? body.detail : undefined;
      const weight = typeof body.weight === "number" ? body.weight : undefined;
      const deps = Array.isArray(body.deps) ? (body.deps as string[]) : undefined;
      const addOpts: { detail?: string; weight?: number; deps?: readonly string[] } = {};
      if (detail !== undefined) addOpts.detail = detail;
      if (weight !== undefined) addOpts.weight = weight;
      if (deps !== undefined) addOpts.deps = deps;
      const task = engine.addTask(missionId, title, addOpts);
      send(res, 201, { task });
      return;
    }
    const depMatch = /^\/tasks\/([^/]+)\/add-dep$/.exec(path);
    if (depMatch) {
      const taskId = decodeURIComponent(depMatch[1] as string);
      const depId = typeof body.depId === "string" ? body.depId : "";
      const task = engine.getTask(taskId);
      engine.addDependency(task.missionId, taskId, depId);
      send(res, 200, { task: engine.getTask(taskId) });
      return;
    }
    const actionMatch = /^\/tasks\/([^/]+)\/(start|advance|cancel)$/.exec(path);
    if (actionMatch) {
      const taskId = decodeURIComponent(actionMatch[1] as string);
      const action = actionMatch[2] as string;
      const note = typeof body.note === "string" ? body.note : "";
      let task;
      if (action === "start") task = engine.start(taskId);
      else if (action === "cancel") task = engine.cancel(taskId, note);
      else {
        const outcome = body.outcome === "done" || body.outcome === "failed" ? body.outcome : "";
        if (outcome === "") {
          send(res, 400, { error: 'body must be {"outcome":"done"|"failed"}' });
          return;
        }
        task = engine.advance(taskId, outcome, note);
      }
      send(res, 200, { task });
      return;
    }
  }

  send(res, 404, { error: `no route for ${method} ${path}` });
}

export function startServer(
  engine: MissionEngine,
  port = 0,
  token: string | undefined = process.env.AMP_TOKEN,
): Promise<ServerHandle> {
  const server = createServer((req, res) => {
    handle(req, res, engine, token).catch((err: unknown) => {
      if (err instanceof PlanError) {
        send(res, 400, { error: err.code, message: err.message });
        return;
      }
      send(res, 500, { error: "internal" });
    });
  });
  return new Promise((resolve, reject) => {
    const address = server.address();
    if (address !== null && typeof address === "object") {
      resolve({ port: address.port, close: () => server.close() });
      return;
    }
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr !== "object") {
        reject(new PlanError("listen", "server failed to bind a port"));
        return;
      }
      resolve({ port: addr.port, close: () => server.close() });
    });
  });
}
