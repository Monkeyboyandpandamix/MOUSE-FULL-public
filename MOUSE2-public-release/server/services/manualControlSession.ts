import path from "path";
import { isSharedVehicleLink } from "../sharedLinks";
import { shareFor } from "../linkShareRegistry";
import type { ChildProcess } from "child_process";
import { safeSpawn } from "../bridge";
import { validateConnectionString } from "../mavlinkConnection";

/**
 * RI-S5: manual control used to start a new Python process (and a new MAVLink
 * link) for every request and send for `durationMs` in a burst, leaving gaps
 * that could trip the RC failsafe. For links that can be shared, a long-lived
 * `manual-session` bridge now keeps one link open and re-sends the latest
 * setpoint at 20 Hz until it expires.
 *
 * Only shareable links get a persistent session: `udpout:`, a remote-link relay
 * port, or an exclusive link (serial, UDP/TCP listener) that has a link share
 * running (RI-S5b, server/services/linkShare.ts). Holding an unshared exclusive
 * link open would stop other commands (abort, mode changes) from reaching the
 * vehicle, so those links keep the one-shot path.
 */

export interface Setpoint {
  x: number;
  y: number;
  z: number;
  r: number;
  buttons: number;
  ttlMs: number;
}

interface Session {
  child: ChildProcess;
  ready: Promise<void>;
  lastError: string | null;
  idleTimer: NodeJS.Timeout | null;
}

const sessions = new Map<string, Session>();
// One interpreter for every bridge (server/pythonEnv.ts); "python3" on PATH may lack pymavlink.
import { PYTHON_EXEC } from "../pythonEnv";
const SERVER_IDLE_MS = 5_000;
const READY_TIMEOUT_MS = 8_000;

export function supportsPersistentSession(connectionString: string): boolean {
  try {
    const v = validateConnectionString(connectionString);
    // A remote-link relay port (REMOTE-LINK-1) is shared by design, like udpout:.
    // A link with a ready link share (RI-S5b) is opened through the share.
    return v.startsWith("udpout:") || isSharedVehicleLink(v) || Boolean(shareFor(v)?.ready);
  } catch {
    return false;
  }
}

type Spawn = typeof safeSpawn;
let spawnImpl: Spawn = safeSpawn;
export function __setManualSpawnForTests(s: Spawn | null): void {
  spawnImpl = s ?? safeSpawn;
}

function startSession(connectionString: string): Session {
  const script = path.resolve(process.cwd(), "scripts", "mavlink_vehicle_control.py");
  const child = spawnImpl(PYTHON_EXEC, [script, "manual-session", "--connection", connectionString], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const session: Session = { child, ready: Promise.resolve(), lastError: null, idleTimer: null };
  session.ready = new Promise<void>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("manual-control link did not come up")), READY_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try {
          const msg = JSON.parse(line);
          if (msg?.ready) {
            clearTimeout(timer);
            resolve();
          } else if (msg?.success === false) {
            session.lastError = String(msg.error || "manual-control link failed");
            clearTimeout(timer);
            reject(new Error(session.lastError));
          }
        } catch {
          /* ignore non-JSON output */
        }
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      const text = d.toString().trim();
      if (text) session.lastError = text.split("\n").pop() || text;
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (sessions.get(connectionString) === session) sessions.delete(connectionString);
      if (session.idleTimer) clearTimeout(session.idleTimer);
      reject(new Error(session.lastError || "manual-control link closed"));
    });
  });
  // Avoid unhandled rejections when nobody awaits a failed start.
  session.ready.catch(() => {});
  sessions.set(connectionString, session);
  return session;
}

function touchIdle(connectionString: string, session: Session): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => stopManualSession(connectionString), SERVER_IDLE_MS);
  session.idleTimer.unref?.();
}

/** Send a setpoint through the persistent session (starting it if needed). */
export async function sendManualSetpoint(connectionString: string, sp: Setpoint): Promise<void> {
  const conn = validateConnectionString(connectionString);
  let session = sessions.get(conn);
  if (!session || session.child.exitCode !== null || session.child.signalCode !== null) {
    session = startSession(conn);
  }
  await session.ready;
  const line =
    JSON.stringify({
      x: Math.round(sp.x),
      y: Math.round(sp.y),
      z: Math.round(sp.z),
      r: Math.round(sp.r),
      buttons: Math.round(sp.buttons),
      ttl_ms: Math.round(sp.ttlMs),
    }) + "\n";
  if (!session.child.stdin || session.child.stdin.destroyed) throw new Error("manual-control link closed");
  session.child.stdin.write(line);
  touchIdle(conn, session);
}

export function stopManualSession(connectionString: string): void {
  const session = sessions.get(connectionString);
  if (!session) return;
  sessions.delete(connectionString);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  try {
    session.child.stdin?.write(JSON.stringify({ stop: true }) + "\n");
    session.child.stdin?.end();
  } catch {
    /* already gone */
  }
  const killTimer = setTimeout(() => {
    if (session.child.exitCode === null && session.child.signalCode === null) session.child.kill("SIGKILL");
  }, 1500);
  killTimer.unref?.();
}

export function activeManualSessions(): string[] {
  return Array.from(sessions.keys());
}
