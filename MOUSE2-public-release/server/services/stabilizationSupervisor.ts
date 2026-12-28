import path from "path";
import { randomBytes } from "crypto";
import type { ChildProcess } from "child_process";
import { safeSpawn } from "../bridge";
import { connectionIdentity, validateConnectionString, ConnectionStringError } from "../mavlinkConnection";
import { maxTakeoffAltitudeM } from "./takeoffLimits";

/**
 * Wind-envelope supervisor (replaces the browser MANUAL_CONTROL stick
 * corrections, STAB-1). The law and the MAVLink I/O live in
 * scripts/stabilization_supervisor.py; this service starts, stops and watches
 * one process per vehicle link and broadcasts its status as
 * `stabilization_supervisor_status`.
 *
 * The process works through the flight controller's own modes only (GUIDED
 * position targets at the hold point, a step lower; LAND at the floor; hand
 * back to LOITER/POSHOLD/BRAKE). Advisory unless `act` is set, and `act` is
 * refused by the route unless the actuation interlock allows it.
 *
 * The process needs its own MAVLink link (like AI follow's ground mode). It
 * stops by itself when its stdin closes, so it does not outlive the server.
 */

type Broadcast = (type: string, data: unknown) => void;
// One interpreter for every bridge (server/pythonEnv.ts); "python3" on PATH may lack pymavlink.
import { PYTHON_EXEC } from "../pythonEnv";
const SCRIPT = () => path.resolve(process.cwd(), "scripts", "stabilization_supervisor.py");

export class SupervisorError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface SupervisorStartRequest {
  connectionString: string;
  act: boolean;
  floorAltM: number;
  droneId?: string;
}

export interface SupervisorStatus {
  sessionId: string;
  connectionString: string;
  droneId?: string;
  act: boolean;
  floorAltM: number;
  startedBy: { userId: string; name?: string };
  startedAt: number;
  running: boolean;
  state: string;
  reason?: string;
  last: any;
  events: Array<{ at: number; event: string; [k: string]: unknown }>;
}

interface Session extends SupervisorStatus {
  child: ChildProcess | null;
}

const sessions = new Map<string, Session>();
type Spawn = typeof safeSpawn;
let spawnImpl: Spawn = safeSpawn;
export function __setSupervisorDepsForTests(d: { spawn?: Spawn | null }): void {
  if ("spawn" in d) spawnImpl = d.spawn ?? safeSpawn;
}

/** Validates and normalizes a start request body. */
export function parseSupervisorStart(body: any, env: NodeJS.ProcessEnv = process.env): SupervisorStartRequest {
  let conn: string;
  try {
    conn = validateConnectionString(String(body?.connectionString ?? ""));
  } catch (err) {
    throw new SupervisorError(err instanceof ConnectionStringError ? err.message : "invalid connectionString");
  }
  if (body?.act !== undefined && typeof body.act !== "boolean") throw new SupervisorError("act must be true or false");
  const floor = body?.floorAltM === undefined ? 10 : Number(body.floorAltM);
  const max = maxTakeoffAltitudeM(env);
  if (!Number.isFinite(floor) || floor < 2 || floor > Math.min(120, max)) {
    throw new SupervisorError(`floorAltM must be between 2 and ${Math.min(120, max)} m`);
  }
  const droneId = body?.droneId === undefined ? undefined : String(body.droneId).slice(0, 128);
  return { connectionString: conn, act: body?.act === true, floorAltM: floor, droneId };
}

export function buildSupervisorArgs(req: SupervisorStartRequest): string[] {
  const a = [SCRIPT(), "run", "--connection", req.connectionString, "--floor-alt", String(req.floorAltM)];
  if (req.act) a.push("--act");
  return a;
}

function publicStatus(s: SupervisorStatus): SupervisorStatus {
  const { sessionId, connectionString, droneId, act, floorAltM, startedBy, startedAt, running, state, reason, last, events } = s;
  return { sessionId, connectionString, droneId, act, floorAltM, startedBy, startedAt, running, state, reason, last, events };
}

export function listSupervisorSessions(): SupervisorStatus[] {
  return Array.from(sessions.values()).map(publicStatus);
}

export function supervisorSessionFor(connectionString: string): SupervisorStatus | null {
  const s = sessions.get(connectionIdentity(connectionString) || connectionString);
  return s ? publicStatus(s) : null;
}

export function startSupervisor(opts: { req: SupervisorStartRequest; user: { userId: string; name?: string }; broadcast: Broadcast }): SupervisorStatus {
  const { req, user, broadcast } = opts;
  const key = connectionIdentity(req.connectionString) || req.connectionString;
  if (sessions.get(key)?.running) throw new SupervisorError("the supervisor is already running on this link", 409);
  const s: Session = {
    sessionId: randomBytes(8).toString("hex"),
    connectionString: req.connectionString,
    droneId: req.droneId,
    act: req.act,
    floorAltM: req.floorAltM,
    startedBy: user,
    startedAt: Date.now(),
    running: true,
    state: "starting",
    last: null,
    events: [],
    child: null,
  };
  sessions.set(key, s);
  const child = spawnImpl(PYTHON_EXEC, buildSupervisorArgs(req), { stdio: ["pipe", "pipe", "pipe"] });
  s.child = child;
  let buf = "";
  let errTail = "";
  const send = () => broadcast("stabilization_supervisor_status", publicStatus(s));
  child.stdout?.on("data", (d: Buffer) => {
    buf += d.toString();
    if (buf.length > 1_000_000) buf = buf.slice(-100_000);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg?.type === "status") {
        s.state = String(msg.state || s.state);
        s.reason = msg.reason ? String(msg.reason).slice(0, 300) : undefined;
        s.last = msg;
        send();
      } else if (msg?.type === "event") {
        s.events = [...s.events, { at: Date.now(), ...msg }].slice(-20);
        send();
      } else if (msg?.type === "error") {
        s.reason = String(msg.error || "error").slice(0, 300);
        send();
      }
    }
  });
  child.stderr?.on("data", (d: Buffer) => {
    errTail = (errTail + d.toString()).slice(-2000);
  });
  child.on("close", (code) => {
    s.running = false;
    s.child = null;
    if (s.state !== "refused" && s.state !== "stopped") {
      s.state = "stopped";
      if (errTail && code !== 0) console.warn(`[stabilization-supervisor] exited ${code}: ${errTail.slice(-300)}`);
      s.reason = s.reason || (code === 0 ? "exited" : `exited_${code}`);
    }
    send();
  });
  send();
  return publicStatus(s);
}

/** Stop the process. A vehicle it holds in GUIDED keeps holding that point. */
export function stopSupervisor(connectionString: string, reason?: string): boolean {
  const s = sessions.get(connectionIdentity(connectionString) || connectionString);
  if (!s?.child || !s.running) return false;
  const child = s.child;
  if (reason) s.reason = reason;
  try {
    child.stdin?.write(JSON.stringify({ cmd: "stop" }) + "\n");
  } catch {
    /* EPIPE handled by safeSpawn */
  }
  const term = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }, 3000);
  term.unref?.();
  return true;
}
