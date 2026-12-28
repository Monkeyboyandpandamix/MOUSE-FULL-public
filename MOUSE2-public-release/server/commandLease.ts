// Command lease, enforced for every API route that acts on a vehicle (LEASE-SCOPE).
//
// The lease (server/routes/shared.ts: getCommandLease/acquireCommandLease) says
// which user is flying a drone. It used to be checked only by
// /api/commands/dispatch, so a user refused there could arm or take off the same
// drone through /api/mavlink/vehicle/action, the swarm routes, mission execute,
// and so on. The API middleware now calls checkCommandLease() for every write
// that targets a vehicle link, before the route runs.
//
// Emergency rule: an action that only makes the vehicle safer (land, return,
// brake/hold/loiter, stopping a mission or follow, cancelling a calibration) is
// let through someone else's lease for a user with the emergency_override
// permission. The lease then passes to that user, and the takeover is logged.
// Without that permission the action is refused like any other.
//
// Not covered: /api/servo/control drives the onboard computer's own GPIO pins,
// not a MAVLink link, so there is no lease key for it. System actions that do
// not come through HTTP (geofence enforcer, follow safety stops, the
// critical-motor auto-LAND) are not users and never need the lease.

import { COMMAND_LEASE_TTL_MS, acquireCommandLease, getCommandLease } from "./routes/shared";
import { parseTerminalCommand } from "@shared/terminalCommands";

/** Flight modes that only make a vehicle safer (ArduPilot and PX4 names). */
export const SAFE_MODES = new Set([
  "LAND",
  "RTL",
  "SMART_RTL",
  "BRAKE",
  "LOITER",
  "HOLD",
  "QLAND",
  "QRTL",
  "QLOITER",
  "AUTO.LAND",
  "AUTO.RTL",
  "AUTO.LOITER",
]);

const SAFE_DISPATCH_TYPES = new Set(["rtl", "land", "loiter", "abort", "mission_stop"]);

/** Writes that read from or plan for a vehicle without changing it. */
const READ_ONLY_WRITES = [
  /^\/api\/mavlink\/mission\/(validate|diff)$/,
  /^\/api\/mavlink\/params\/compare$/,
  /^\/api\/mavlink\/dataflash\//,
  /^\/api\/mavlink\/geotag\//,
  /^\/api\/mavlink\/radio-sik\/modem-query$/,
  /^\/api\/mavlink\/rtk\/profiles/,
  /^\/api\/mavlink\/swarm\/formation-plan$/,
];

/** Writes that act on a vehicle link. */
const VEHICLE_WRITES = [
  /^\/api\/commands\/dispatch$/,
  /^\/api\/mavlink\//,
  /^\/api\/follow\/(start|stop|select|px4-offboard-loss-hold)$/,
  // Cancelling the critical-motor auto-LAND keeps the vehicle flying: the lease
  // holder only, and not a safety action (no emergency override). Takes the lease.
  /^\/api\/motor-autoland\/[^/]+\/cancel$/,
  /^\/api\/gps-denied\/(configure|source-set)$/,
  // The wind-envelope supervisor (STAB-1) acts only when started with act=true; stopping it sends nothing.
  /^\/api\/stabilization\/supervisor\/start$/,
  /^\/api\/firmware\/(flash|recover-bootloader)$/,
  /^\/api\/drone\/follow$/,
  /^\/api\/missions\/[^/]+\/execute$/,
  /^\/api\/missions\/runs\/[^/]+\/(stop|complete)$/,
  /^\/api\/automation\/scripts\/execute$/,
  // Starting a stream adds ground-station heartbeats (and GPS-denied switching);
  // stopping it in flight makes the vehicle's lost-link failsafe fire.
  /^\/api\/telemetry\/streams(\/[^/]+)?$/,
];

/** Writes that are checked but do not take the lease (they are not flying the drone). */
// A link share only relays frames; it sends nothing of its own to the vehicle.
const CHECK_ONLY = [/^\/api\/telemetry\/streams/, /^\/api\/mavlink\/(rtk|gps-inject)\//, /^\/api\/mavlink\/link-share\//];

const isWrite = (method: string) => !["GET", "HEAD", "OPTIONS"].includes(String(method || "").toUpperCase());

export function isVehicleWrite(apiPath: string, method: string, body: any): boolean {
  if (!isWrite(method)) return false;
  if (READ_ONLY_WRITES.some((r) => r.test(apiPath))) return false;
  if (!VEHICLE_WRITES.some((r) => r.test(apiPath))) return false;
  // Previews write nothing.
  if (apiPath === "/api/gps-denied/configure" && body?.dryRun !== false) return false;
  if (apiPath === "/api/mavlink/failsafe/lost-link" && body?.dryRun === true) return false;
  if (apiPath === "/api/stabilization/supervisor/start" && body?.act !== true) return false; // advisory only
  // A read-only terminal command (param show) reads the vehicle, like GET /api/mavlink/params.
  if (apiPath === "/api/commands/dispatch") {
    const type = str(body?.commandType || body?.type).toLowerCase();
    if (type === "terminal" || type === "terminal_command") {
      const parsed = parseTerminalCommand(body?.payload?.command || body?.command);
      if (parsed.ok && parsed.readOnly) return false;
    }
  }
  return true;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** The vehicle links a request names (body, payload, swarm lists, query). */
export function requestTargets(apiPath: string, body: any, query: any, env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    const s = str(v);
    if (s) out.add(s);
  };
  add(body?.connectionString);
  add(body?.payload?.connectionString);
  if (Array.isArray(body?.connectionStrings)) body.connectionStrings.forEach(add);
  if (Array.isArray(body?.slots)) body.slots.forEach((s: any) => add(s?.connectionString));
  add(query?.connectionString);
  // /api/mavlink/command falls back to the server's default link.
  if (out.size === 0 && apiPath === "/api/mavlink/command") add(env.MAVLINK_CONNECTION);
  return Array.from(out);
}

/** Does this request only make the vehicle safer? (the emergency rule) */
export function isSafetyAction(apiPath: string, body: any): boolean {
  const mode = (v: unknown) => SAFE_MODES.has(str(v).toUpperCase());
  if (/^\/api\/follow\/stop$/.test(apiPath)) return true;
  if (/^\/api\/missions\/runs\/[^/]+\/stop$/.test(apiPath)) return true;
  if (apiPath === "/api/mavlink/calibration/cancel") return true;
  if (apiPath === "/api/commands/dispatch") {
    const type = str(body?.commandType || body?.type).toLowerCase();
    if (SAFE_DISPATCH_TYPES.has(type)) return true;
    if (type === "set_mode") return mode(body?.payload?.mode);
    if (type === "terminal" || type === "terminal_command") {
      const m = str(body?.payload?.command || body?.command).match(/^mavlink_shell\s+'mode\s+([a-z0-9_.]+)'$/i);
      return !!m && mode(m[1]);
    }
    return false;
  }
  if (apiPath === "/api/mavlink/vehicle/action") return str(body?.action).toLowerCase() === "set_mode" && mode(body?.mode);
  if (apiPath === "/api/mavlink/swarm/action" || apiPath === "/api/mavlink/swarm/sync-action") {
    const action = str(body?.action).toLowerCase();
    if (action === "rtl" || action === "land") return true;
    return action === "set_mode" && mode(body?.mode ?? body?.params?.mode);
  }
  return false;
}

export interface LeaseUser {
  userId: string;
  name?: string;
  canOverride: boolean;
}

export type LeaseDecision =
  | { ok: true; targets: string[]; acquire: boolean; override: Array<{ connectionString: string; from: string }> }
  | { ok: false; status: 409; body: { success: false; error: string; lease: { heldBy: string } } };

/**
 * Decide whether `user` may send this request. `targets` are the links it acts on
 * (requestTargets plus any the caller resolved, e.g. a mission run's link).
 */
export function checkCommandLease(apiPath: string, body: any, targets: string[], user: LeaseUser): LeaseDecision {
  const safety = isSafetyAction(apiPath, body);
  const override: Array<{ connectionString: string; from: string }> = [];
  for (const conn of targets) {
    const lease = getCommandLease(conn);
    if (!lease || lease.userId === user.userId) continue;
    const heldBy = lease.userName || lease.userId;
    if (safety && user.canOverride) {
      override.push({ connectionString: conn, from: heldBy });
      continue;
    }
    const secs = Math.ceil((COMMAND_LEASE_TTL_MS - (Date.now() - lease.acquiredAt)) / 1000);
    return {
      ok: false,
      status: 409,
      body: {
        success: false,
        error:
          `Drone controlled by ${heldBy}. Command lease expires in ${secs}s.` +
          (safety ? " Landing or returning another user's drone needs the Emergency Override permission." : ""),
        lease: { heldBy },
      },
    };
  }
  return { ok: true, targets, acquire: !CHECK_ONLY.some((r) => r.test(apiPath)) || override.length > 0, override };
}

/** Take (or refresh) the lease on every target after the request succeeded. */
export function takeLease(targets: string[], user: LeaseUser): void {
  for (const conn of targets) acquireCommandLease(conn, user.userId, user.name || user.userId);
}
