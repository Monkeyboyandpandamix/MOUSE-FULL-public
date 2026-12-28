import path from "path";
import { isSharedVehicleLink } from "../sharedLinks";
import { shareFor } from "../linkShareRegistry";
import type { ChildProcess } from "child_process";
import { safeSpawn } from "../bridge";
import { validateConnectionString, ConnectionStringError, connectionIdentity } from "../mavlinkConnection";
import { enforceGeofence, fenceAltitudeFromLog } from "./geofenceEnforcer";
import { MotorTelemetryPipeline } from "./motorTelemetry";
import { clearMotorAutoLand, noteMotorAutoLandVehicle, onMotorAlertChanged } from "./motorAutoLand";

/**
 * RI-GEO-FEED: server-side telemetry per drone.
 *
 * Without it, the server only ever saw a vehicle's position when an external
 * onboard process POSTed /api/flight-logs, so the server geofence never ran and
 * the UI had no live attitude for a real vehicle. A stream is one long-lived
 * `mavlink_telemetry_stream.py` per drone; every row is broadcast over the
 * WebSocket as `telemetry` (flight-log field names) and checked against the
 * drone's geofence, with the authority to dispatch its action (the stream was
 * started by a user with flight_control, or by the operator's environment).
 *
 * The stream needs its own link: serial ports, single-client TCP and UDP
 * listeners are exclusive, so the command link cannot be reused unless it is a
 * shareable `udpout:` link. Typically a second mavlink-router / MAVProxy output.
 */

type Broadcast = (type: string, data: unknown) => void;

export interface StreamStatus {
  droneId: string;
  connectionString: string;
  running: boolean;
  startedAt: number;
  lastRowAt: number | null;
  rows: number;
  /** Lifetime restart count (shown in the status). */
  restarts: number;
  lastError: string | null;
  /** Last GPS-denied navigation event (gps_lost, switched, ...), if any. */
  lastNavEvent?: { event: string; message: string; severity: string; at: number } | null;
}

interface Stream extends StreamStatus {
  child: ChildProcess | null;
  /** Exits since the stream last produced data; sets the restart delay. */
  failuresInARow: number;
  wanted: boolean;
  restartTimer: NodeJS.Timeout | null;
  broadcast: Broadcast;
  /** Motor-health rows ("frame", "motors", "statustext"): see ./motorTelemetry.ts. */
  motors?: MotorTelemetryPipeline;
}

const streams = new Map<string, Stream>();
// One interpreter for every bridge (server/pythonEnv.ts); "python3" on PATH may lack pymavlink.
import { PYTHON_EXEC } from "../pythonEnv";
const RESTART_MIN_MS = 2_000;
const RESTART_MAX_MS = 30_000;

type Spawn = typeof safeSpawn;
let spawnImpl: Spawn = safeSpawn;
type Enforce = typeof enforceGeofence;
let enforceImpl: Enforce = enforceGeofence;
export function __setTelemetryStreamDepsForTests(deps: { spawn?: Spawn | null; enforce?: Enforce | null }): void {
  if ("spawn" in deps) spawnImpl = deps.spawn ?? safeSpawn;
  if ("enforce" in deps) enforceImpl = deps.enforce ?? enforceGeofence;
}

export class TelemetryStreamError extends Error {}

/** A link can carry both commands and a stream only if it is shareable: udpout:, or a remote-link relay port. */
export function checkStreamLink(streamConnection: string, commandConnection: string | null | undefined): string {
  let stream: string;
  try {
    stream = validateConnectionString(streamConnection);
  } catch (err) {
    throw new TelemetryStreamError(err instanceof ConnectionStringError ? err.message : "Invalid connection string");
  }
  let command: string | null = null;
  try {
    command = commandConnection ? validateConnectionString(commandConnection) : null;
  } catch {
    command = null;
  }
  if (command && command === stream && !stream.startsWith("udpout:") && !isSharedVehicleLink(stream) && !shareFor(stream)) {
    throw new TelemetryStreamError(
      "The telemetry stream needs its own link: this one is also the drone's command link and is exclusive " +
        "(serial, TCP or a UDP listener), so holding it open would block commands such as abort. " +
        "Start a link share for it (POST /api/mavlink/link-share/start) or use a second mavlink-router/MAVProxy output.",
    );
  }
  return stream;
}

function handleRow(s: Stream, row: any) {
  if (!row || row.type !== "telemetry") return;
  // Only real numbers: Number(null) is 0, which would put the vehicle at 0,0
  // and trip every geofence.
  const lat = row.latitude;
  const lng = row.longitude;
  if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
  s.lastRowAt = Date.now();
  s.rows += 1;
  const { type: _t, ...fields } = row;
  const log = { ...fields, droneId: s.droneId, timestamp: new Date(s.lastRowAt).toISOString(), source: "server_stream" };
  s.broadcast("telemetry", log);
  void enforceImpl({
    droneId: s.droneId,
    position: { lat, lng, altitude: fenceAltitudeFromLog(row) },
    broadcast: s.broadcast,
    canDispatchActions: true,
  }).catch((err) => console.warn(`[telemetry] geofence check failed for ${s.droneId}: ${err?.message || err}`));
}

/**
 * GPS-denied navigation: the stream's GPS-health monitor (scripts/gps_nav_monitor.py)
 * may switch EKF source sets itself when the on-board switcher is not running.
 * On unless MOUSE_GPS_DENIED_AUTO_SWITCH=0; it only ever acts when the flight
 * controller has GPS in source set 1 and a non-GPS set 2 (docs/GPS_DENIED.md).
 */
export function streamArgs(connectionString: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const args = ["--connection", connectionString];
  if (String(env.MOUSE_GPS_DENIED_AUTO_SWITCH ?? "1").trim() !== "0") args.push("--auto-ekf-source");
  return args;
}

/** A GPS-denied navigation event from the stream, relayed to operators. */
function handleNavEvent(s: Stream, msg: any) {
  const event = String(msg.event || "").slice(0, 40);
  const message = String(msg.message || "").slice(0, 300);
  const severity = ["info", "warning", "critical"].includes(msg.severity) ? msg.severity : "warning";
  s.lastNavEvent = { event, message, severity, at: Date.now() };
  s.broadcast("gps_denied_event", {
    droneId: s.droneId,
    event,
    message,
    severity,
    set: typeof msg.set === "number" ? msg.set : null,
    timestamp: new Date().toISOString(),
  });
}

function handleMotorRow(s: Stream, row: any) {
  s.motors ??= new MotorTelemetryPipeline();
  // Flight mode / autopilot / armed from the same row: the auto-LAND decides on them (./motorAutoLand.ts).
  if (row?.type === "motors") noteMotorAutoLandVehicle(s.droneId, row, s.broadcast);
  for (const ev of s.motors.handleRow(row)) {
    s.broadcast(ev.type, { ...ev.data, droneId: s.droneId, timestamp: new Date().toISOString() });
    if (ev.type === "motor_alert") {
      if (ev.data.alert) console.warn(`[telemetry] ${s.droneId}: motor alert (${ev.data.alert.level}): ${ev.data.alert.reason}`);
      onMotorAlertChanged(s.droneId, ev.data.alert, s.broadcast);
    }
  }
}

function spawnStream(s: Stream) {
  const script = path.resolve(process.cwd(), "scripts", "mavlink_telemetry_stream.py");
  const child = spawnImpl(PYTHON_EXEC, [script, ...streamArgs(s.connectionString)], { stdio: ["ignore", "pipe", "pipe"] });
  s.child = child;
  s.running = true;
  let buf = "";
  // Drain stderr: a full, unread pipe (~64 KB of warnings) blocks the child
  // without it exiting, so it would never be restarted. Keep the last lines for logs.
  let stderrTail = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderrTail = (stderrTail + d.toString()).slice(-4000);
  });
  child.on("close", (code: number | null) => {
    if (code && stderrTail.trim()) console.warn(`[${path.basename(script)}] exited ${code}: ${stderrTail.trim().split("\n").slice(-3).join(" | ")}`);
  });
  child.stdout?.on("data", (d: Buffer) => {
    buf += d.toString();
    if (buf.length > 1_000_000) buf = buf.slice(-100_000);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg?.type === "error" || msg?.success === false) {
          s.lastError = String(msg.error || "stream error");
          continue;
        }
        // The link works again: the next exit restarts after the shortest delay.
        s.failuresInARow = 0;
        if (msg?.type === "ready") s.lastError = null;
        else if (msg?.type === "nav_event") handleNavEvent(s, msg);
        else if (msg?.type === "frame" || msg?.type === "motors" || msg?.type === "statustext") handleMotorRow(s, msg);
        else handleRow(s, msg);
      } catch {
        /* ignore non-JSON output */
      }
    }
  });
  child.on("close", () => {
    s.child = null;
    s.running = false;
    if (!s.wanted) return;
    s.restarts += 1;
    s.failuresInARow += 1;
    // Back off while the link keeps failing; a stream that delivered data before
    // exiting starts again after the shortest delay.
    const delay = Math.min(RESTART_MAX_MS, RESTART_MIN_MS * 2 ** Math.min(4, s.failuresInARow - 1));
    s.restartTimer = setTimeout(() => {
      s.restartTimer = null;
      if (s.wanted) spawnStream(s);
    }, delay);
    s.restartTimer.unref?.();
  });
}

export function startTelemetryStream(opts: {
  droneId: string;
  connectionString: string;
  commandConnectionString?: string | null;
  broadcast: Broadcast;
}): StreamStatus {
  const droneId = String(opts.droneId || "").trim();
  if (!droneId) throw new TelemetryStreamError("droneId is required");
  const connectionString = checkStreamLink(opts.connectionString, opts.commandConnectionString);
  stopTelemetryStream(droneId);
  const s: Stream = {
    droneId,
    connectionString,
    running: false,
    startedAt: Date.now(),
    lastRowAt: null,
    rows: 0,
    restarts: 0,
    failuresInARow: 0,
    lastError: null,
    lastNavEvent: null,
    child: null,
    wanted: true,
    restartTimer: null,
    broadcast: opts.broadcast,
  };
  streams.set(droneId, s);
  spawnStream(s);
  return statusOf(s);
}

export function stopTelemetryStream(droneId: string): boolean {
  const s = streams.get(droneId);
  if (!s) return false;
  s.wanted = false;
  if (s.restartTimer) clearTimeout(s.restartTimer);
  s.child?.kill("SIGTERM");
  streams.delete(droneId);
  clearMotorAutoLand(droneId);
  return true;
}

/**
 * Restart the running streams on these links (connectionIdentity names) so
 * they pick up a changed signing key (RI-S9b): the bridge is killed and the
 * normal restart path spawns it again, with the key safeSpawn now finds.
 * Returns the drone ids restarted.
 */
export function restartTelemetryStreamsOnLinks(links: Iterable<string>): string[] {
  const wanted = new Set(links);
  const out: string[] = [];
  for (const s of Array.from(streams.values())) {
    if (!s.wanted || !wanted.has(connectionIdentity(s.connectionString))) continue;
    out.push(s.droneId);
    s.failuresInARow = 0; // back on the shortest restart delay
    if (s.child) s.child.kill("SIGTERM");
  }
  return out;
}

export function stopAllTelemetryStreams(): void {
  for (const id of Array.from(streams.keys())) stopTelemetryStream(id);
}

function statusOf(s: Stream): StreamStatus {
  const { droneId, connectionString, running, startedAt, lastRowAt, rows, restarts, lastError, lastNavEvent } = s;
  return { droneId, connectionString, running, startedAt, lastRowAt, rows, restarts, lastError, lastNavEvent: lastNavEvent ?? null };
}

export function telemetryStreamStatus(): StreamStatus[] {
  return Array.from(streams.values()).map(statusOf);
}

/** MOUSE_TELEMETRY_STREAMS="droneId=connection;droneId2=connection" -> pairs. */
export function parseTelemetryStreamsEnv(raw: string | undefined): Array<{ droneId: string; connectionString: string }> {
  return String(raw || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const i = part.indexOf("=");
      return i > 0 ? { droneId: part.slice(0, i).trim(), connectionString: part.slice(i + 1).trim() } : null;
    })
    .filter((x): x is { droneId: string; connectionString: string } => !!x && !!x.droneId && !!x.connectionString);
}
