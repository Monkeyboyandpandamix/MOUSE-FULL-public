import type { MotorAlert } from "@shared/motorHealth";
import { storage } from "../storage.js";
import { dispatchSafetyAction, type DispatchResult } from "./geofenceEnforcer";

/**
 * Critical motor alert -> alert + 5 s auto-LAND (owner decision 2026-12-08).
 *
 * When the motor-health monitor (shared/motorHealth.ts, fed by
 * ./motorTelemetry.ts from the server's telemetry stream) raises a critical
 * "land now" alert, the server, not the browser, starts a 5-second countdown
 * that any pilot with flight_control (and the command lease) can cancel
 * (POST /api/motor-autoland/:droneId/cancel). If it is not cancelled and the
 * autopilot, not the pilot, is flying the vehicle, LAND is commanded through
 * the same lease-exempt safety dispatch path as the geofence enforcer
 * (./geofenceEnforcer.ts dispatchSafetyAction: it first preempts one-shot
 * manual control and an AI follow loop on the link).
 *
 * A pilot is never overridden: LAND is commanded only in the modes below,
 * checked when the countdown starts, on every telemetry row during it, and
 * again when it ends. Any other mode (or telemetry older than
 * MODE_FRESH_MS, or an unknown autopilot) means alert only.
 *
 * - ArduPilot (ArduCopter): AUTO, GUIDED. Not RTL / SMART_RTL / AUTO_RTL (the
 *   vehicle is already on its way home and lands at the end; the owner's
 *   decision keeps it out), not LAND (already landing), not LOITER / POSHOLD /
 *   ALT_HOLD / STABILIZE / ACRO / SPORT / DRIFT / FLOWHOLD / ZIGZAG / BRAKE
 *   (pilot on the sticks, or a stop the pilot chose), not CIRCLE / FOLLOW /
 *   GUIDED_NOGPS / THROW / AUTOTUNE / SYSTEMID (conservatively: the pilot can
 *   steer CIRCLE, FOLLOW and GUIDED_NOGPS are driven by another program that
 *   may be handling the failure, and the rest are test/launch modes).
 * - PX4: AUTO.MISSION, OFFBOARD, AUTO.LOITER (Hold). pymavlink names them
 *   MISSION, OFFBOARD and LOITER; on ArduPilot "LOITER" is a pilot mode, so
 *   the autopilot type decides. Not RTL, LAND, TAKEOFF, FOLLOWME, RTGS, and
 *   none of the manual modes (MANUAL, STABILIZED, ACRO, RATTITUDE, ALTCTL,
 *   POSCTL).
 *
 * One auto-LAND per alert event: once counting has started (and ended in any
 * way) nothing more happens until the alert clears, then it re-arms. Disabled
 * with MOUSE_MOTOR_AUTOLAND=0 (the alert and the one-click Land stay).
 *
 * WebSocket: `motor_autoland` {droneId, phase, ...}:
 *   countdown  {deadline, remainingMs, countdownMs, mode, autopilot}
 *   cancelled  {by}
 *   commanded  {mode}                      LAND sent to the bridge
 *   result     {confirmed, ack, ackName, error}
 *   skipped    {reason}                    alert only: pilot flying, disarmed, stale telemetry, ...
 *   cleared                                the alert went away (re-armed)
 *   disabled                               MOUSE_MOTOR_AUTOLAND=0
 */

export const MOTOR_AUTOLAND_COUNTDOWN_MS = 5_000;
/** Mode/armed state older than this is not trusted to decide (the stream sends ~4 rows/s). */
export const MODE_FRESH_MS = 3_000;

export const ARDUPILOT_AUTOLAND_MODES = new Set(["AUTO", "GUIDED"]);
export const PX4_AUTOLAND_MODES = new Set(["MISSION", "OFFBOARD", "LOITER", "AUTO.MISSION", "AUTO.LOITER"]);

export type Autopilot = "ardupilot" | "px4" | null;

export function autopilotFlying(autopilot: Autopilot | string | null | undefined, mode: string | null | undefined): boolean {
  const m = String(mode ?? "").trim().toUpperCase();
  if (!m) return false;
  if (autopilot === "ardupilot") return ARDUPILOT_AUTOLAND_MODES.has(m);
  if (autopilot === "px4") return PX4_AUTOLAND_MODES.has(m);
  return false;
}

export function motorAutoLandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MOUSE_MOTOR_AUTOLAND ?? "1").trim() !== "0";
}

/** The alert that starts a countdown: critical, with "land now" as the advice. */
export function isLandNowAlert(a: MotorAlert | null | undefined): boolean {
  return !!a && a.level === "critical" && a.action === "land_now";
}

type Broadcast = (type: string, data: unknown) => void;
type Audit = (level: "info" | "warn" | "error", source: string, message: string, details?: unknown) => void;

interface VehicleSeen {
  mode: string | null;
  autopilot: Autopilot;
  armed: boolean;
  at: number;
}

export type AutoLandPhase = "idle" | "countdown" | "cancelled" | "commanded" | "skipped" | "disabled";

interface DroneState {
  droneId: string;
  phase: AutoLandPhase;
  eventId: number;
  alert: MotorAlert | null;
  deadline: number | null;
  timer: NodeJS.Timeout | null;
  /** The drone's command link (lease key and LAND target), looked up when counting starts. */
  connectionString: string | null;
  vehicle: VehicleSeen | null;
  broadcast: Broadcast;
  outcome: Record<string, unknown> | null;
}

export interface MotorAutoLandStatus {
  droneId: string;
  phase: AutoLandPhase;
  eventId: number;
  deadline: number | null;
  remainingMs: number | null;
  connectionString: string | null;
  outcome: Record<string, unknown> | null;
}

type Dispatch = (connectionString: string) => Promise<DispatchResult>;
type DroneLookup = (droneId: string) => Promise<{ connectionString?: string | null; connection?: string | null } | undefined | null>;

const defaultDispatch: Dispatch = (conn) => dispatchSafetyAction(conn, "land", "motor_autoland");
const defaultLookup: DroneLookup = async (id) => (await storage.getDrone(id)) as any;

const deps: { dispatch: Dispatch; lookup: DroneLookup; now: () => number; env: NodeJS.ProcessEnv; audit: Audit | null } = {
  dispatch: defaultDispatch,
  lookup: defaultLookup,
  now: () => Date.now(),
  env: process.env,
  audit: null,
};

export function __setMotorAutoLandDepsForTests(d: { dispatch?: Dispatch | null; lookup?: DroneLookup | null; now?: (() => number) | null; env?: NodeJS.ProcessEnv | null }): void {
  if ("dispatch" in d) deps.dispatch = d.dispatch ?? defaultDispatch;
  if ("lookup" in d) deps.lookup = d.lookup ?? defaultLookup;
  if ("now" in d) deps.now = d.now ?? (() => Date.now());
  if ("env" in d) deps.env = d.env ?? process.env;
}

/** Audit sink (the server's debug-event log); set when the routes are registered. */
export function setMotorAutoLandAudit(a: Audit | null): void {
  deps.audit = a;
}

const states = new Map<string, DroneState>();
let nextEventId = 1;

function audit(level: "info" | "warn" | "error", message: string, details: Record<string, unknown>): void {
  console.warn(`[motor-autoland] ${message} ${JSON.stringify(details)}`);
  try {
    deps.audit?.(level, "motor.autoland", message, details);
  } catch {
    /* the audit sink must never break the safety path */
  }
}

function stateFor(droneId: string, broadcast: Broadcast): DroneState {
  let s = states.get(droneId);
  if (!s) {
    s = { droneId, phase: "idle", eventId: 0, alert: null, deadline: null, timer: null, connectionString: null, vehicle: null, broadcast, outcome: null };
    states.set(droneId, s);
  }
  s.broadcast = broadcast;
  return s;
}

function send(s: DroneState, phase: string, extra: Record<string, unknown> = {}): void {
  const msg = { droneId: s.droneId, eventId: s.eventId, phase, motor: s.alert?.motor ?? null, ...extra, timestamp: new Date(deps.now()).toISOString() };
  if (phase !== "countdown") s.outcome = { phase, ...extra };
  s.broadcast("motor_autoland", msg);
}

function stopTimer(s: DroneState): void {
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.deadline = null;
}

function fresh(v: VehicleSeen | null, now: number): VehicleSeen | null {
  return v && now - v.at <= MODE_FRESH_MS ? v : null;
}

/** Why LAND must not be commanded now, or null when it may be. */
function refusal(s: DroneState, now: number): string | null {
  const v = fresh(s.vehicle, now);
  if (!v) return "no recent telemetry (flight mode unknown)";
  if (!v.armed) return "vehicle disarmed";
  if (!v.autopilot) return "autopilot type unknown";
  if (!autopilotFlying(v.autopilot, v.mode)) return `pilot or another mode in control (${v.mode || "unknown mode"})`;
  return null;
}

function skip(s: DroneState, reason: string): void {
  stopTimer(s);
  s.phase = "skipped";
  send(s, "skipped", { reason, mode: s.vehicle?.mode ?? null });
  audit("info", "Auto-LAND not commanded: alert only", { droneId: s.droneId, eventId: s.eventId, reason, mode: s.vehicle?.mode ?? null });
}

function startCountdown(s: DroneState, now: number): void {
  s.eventId = nextEventId++;
  if (!motorAutoLandEnabled(deps.env)) {
    s.phase = "disabled";
    send(s, "disabled", { reason: "MOUSE_MOTOR_AUTOLAND=0" });
    return;
  }
  const why = refusal(s, now);
  if (why) {
    skip(s, why);
    return;
  }
  s.phase = "countdown";
  s.deadline = now + MOTOR_AUTOLAND_COUNTDOWN_MS;
  s.connectionString = null;
  const eventId = s.eventId;
  void Promise.resolve(deps.lookup(s.droneId))
    .then((d) => {
      if (s.eventId !== eventId) return;
      const conn = String(d?.connectionString || d?.connection || "").trim();
      s.connectionString = conn || null;
    })
    .catch(() => undefined);
  send(s, "countdown", {
    deadline: s.deadline,
    remainingMs: MOTOR_AUTOLAND_COUNTDOWN_MS,
    countdownMs: MOTOR_AUTOLAND_COUNTDOWN_MS,
    mode: s.vehicle?.mode ?? null,
    autopilot: s.vehicle?.autopilot ?? null,
    reason: s.alert?.reason ?? null,
  });
  audit("warn", "Critical motor alert: auto-LAND countdown started", { droneId: s.droneId, eventId, mode: s.vehicle?.mode ?? null, motor: s.alert?.motor ?? null });
  s.timer = setTimeout(() => void expire(s, eventId), MOTOR_AUTOLAND_COUNTDOWN_MS);
  s.timer.unref?.();
}

async function expire(s: DroneState, eventId: number): Promise<void> {
  if (s.eventId !== eventId || s.phase !== "countdown") return;
  s.timer = null;
  s.deadline = null;
  const now = deps.now();
  const why = refusal(s, now);
  if (why) {
    skip(s, why);
    return;
  }
  let conn = s.connectionString;
  if (!conn) {
    try {
      const d = await deps.lookup(s.droneId);
      conn = String(d?.connectionString || d?.connection || "").trim() || null;
    } catch {
      conn = null;
    }
  }
  if (s.eventId !== eventId || s.phase !== "countdown") return; // cancelled or cleared meanwhile
  if (!conn) {
    skip(s, "the drone has no command link configured");
    return;
  }
  s.connectionString = conn;
  s.phase = "commanded";
  const mode = s.vehicle?.mode ?? null;
  send(s, "commanded", { mode });
  audit("warn", "Auto-LAND commanded after critical motor alert", { droneId: s.droneId, eventId, mode, connectionString: conn });
  let r: DispatchResult;
  try {
    r = await deps.dispatch(conn);
  } catch (err: any) {
    r = { ok: false, ack: null, error: err?.message || "dispatch failed" };
  }
  send(s, "result", { confirmed: r.ok, ack: r.ack, ackName: r.ackName ?? null, error: r.error ?? null });
  audit(r.ok ? "info" : "error", r.ok ? "Auto-LAND confirmed by the vehicle" : "Auto-LAND NOT confirmed", {
    droneId: s.droneId, eventId, ack: r.ack, ackName: r.ackName ?? null, error: r.error ?? null,
  });
}

/**
 * Latest mode / armed state of the vehicle, from each motors row of its
 * telemetry stream. During a countdown, a switch to a mode where the pilot
 * flies ends it at once (alert only).
 */
export function noteMotorAutoLandVehicle(
  droneId: string,
  v: { flightMode?: unknown; autopilot?: unknown; armed?: unknown; modeAgeMs?: unknown },
  broadcast: Broadcast,
  now: number = deps.now(),
): void {
  const s = stateFor(droneId, broadcast);
  const ap = v.autopilot === "ardupilot" || v.autopilot === "px4" ? v.autopilot : null;
  const mode = typeof v.flightMode === "string" && v.flightMode ? v.flightMode : null;
  // The mode comes from the vehicle's last heartbeat: date it by that, not by this row.
  const age = typeof v.modeAgeMs === "number" && Number.isFinite(v.modeAgeMs) && v.modeAgeMs >= 0 ? v.modeAgeMs : null;
  s.vehicle = { mode, autopilot: ap, armed: v.armed === true, at: mode === null ? -Infinity : now - (age ?? 0) };
  if (s.phase === "countdown") {
    const why = refusal(s, now);
    if (why) skip(s, why);
  }
}

/** The motor-health alert for this drone changed (new, changed or cleared). */
export function onMotorAlertChanged(droneId: string, alert: MotorAlert | null, broadcast: Broadcast, now: number = deps.now()): void {
  const s = stateFor(droneId, broadcast);
  s.alert = alert;
  if (!isLandNowAlert(alert)) {
    if (s.phase !== "idle") {
      const wasCounting = s.phase === "countdown";
      stopTimer(s);
      s.phase = "idle";
      send(s, "cleared", { duringCountdown: wasCounting });
      if (wasCounting) audit("info", "Motor alert cleared during the auto-LAND countdown: nothing commanded", { droneId, eventId: s.eventId });
    }
    return;
  }
  if (s.phase !== "idle") return; // one auto-LAND per event: re-arms only after the alert clears
  startCountdown(s, now);
}

export class MotorAutoLandError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Pilot cancel: only while the countdown runs. */
export function cancelMotorAutoLand(droneId: string, by: { userId: string; name?: string }): MotorAutoLandStatus {
  const s = states.get(droneId);
  if (!s || s.phase !== "countdown") {
    throw new MotorAutoLandError(
      s?.phase === "commanded" ? "LAND has already been commanded: take over with a mode change" : "No auto-LAND countdown is running for this drone",
      409,
    );
  }
  stopTimer(s);
  s.phase = "cancelled";
  const who = by.name || by.userId;
  send(s, "cancelled", { by: who });
  audit("warn", "Auto-LAND cancelled by the pilot", { droneId, eventId: s.eventId, userId: by.userId, by: who });
  return statusOf(s);
}

function statusOf(s: DroneState): MotorAutoLandStatus {
  const now = deps.now();
  return {
    droneId: s.droneId,
    phase: s.phase,
    eventId: s.eventId,
    deadline: s.deadline,
    remainingMs: s.deadline ? Math.max(0, s.deadline - now) : null,
    connectionString: s.connectionString,
    outcome: s.outcome,
  };
}

export function motorAutoLandStatus(droneId?: string): MotorAutoLandStatus[] {
  const list = Array.from(states.values()).filter((s) => !droneId || s.droneId === droneId);
  return list.map(statusOf);
}

/** The command link of a running countdown (the cancel route's lease target). */
export function motorAutoLandLeaseTarget(droneId: string): string | null {
  const s = states.get(droneId);
  return s && s.phase === "countdown" ? s.connectionString : null;
}

/** The drone's stream stopped: drop its state (a countdown in progress ends without LAND). */
export function clearMotorAutoLand(droneId: string): void {
  const s = states.get(droneId);
  if (!s) return;
  if (s.phase === "countdown") skip(s, "telemetry stream stopped");
  stopTimer(s);
  states.delete(droneId);
}

export function clearAllMotorAutoLand(): void {
  for (const s of Array.from(states.values())) stopTimer(s);
  states.clear();
}
