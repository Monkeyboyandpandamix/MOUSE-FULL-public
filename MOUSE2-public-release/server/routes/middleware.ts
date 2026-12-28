import { getSession, getCachedSession } from "../sessionStore";
import type { ServerSession } from "../sessionStore";
import { ROLE_PERMISSIONS, type PermissionId } from "@shared/permissions";

/** Paths that bypass auth. /api/health is intentionally unauthenticated for load balancers and Electron startup. */
export const PUBLIC_API_PATHS = new Set([
  "/api/health",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/google/callback",
  // Not /api/runtime-config: it needs a session (COV7-RTCFG). The client's
  // patched fetch (main.tsx) sends the stored session token with it.
  "/api/cloud/config/public",
  "/api/csp-report",
  // Companion computers (REMOTE-LINK-1): an enrollment code or a device credential, not a session.
  "/api/remote-link/enroll",
  "/api/remote-link/device/rotate",
]);

/** Async session validation using shared store (Firestore/file on cache miss) for multi-instance support. */
export async function validateSessionAsync(token: string | undefined): Promise<ServerSession | null> {
  if (!token) return null;
  return getSession(token);
}

/** @deprecated Use validateSessionAsync for request-time auth. Sync check only hits memory cache. */
export function validateSession(token: string | undefined): ServerSession | null {
  return getCachedSession(token);
}

export function requestSession(req: any): ServerSession | null {
  return (req as any).serverSession ?? null;
}

export function hasServerPermission(session: ServerSession | null, permission: PermissionId): boolean {
  if (!session) return false;
  const role = String(session.role || "viewer").toLowerCase();
  if (role === "admin") return true;
  return (ROLE_PERMISSIONS[role] || []).includes(permission);
}

/** Async auth middleware: validates session via shared store (Firestore/file) for multi-instance support. */
export function requireAuth(req: any, res: any, next: any): void {
  const token = req?.headers?.["x-session-token"];
  const normalizedToken = typeof token === "string" ? token : Array.isArray(token) ? token[0] : undefined;
  getSession(normalizedToken)
    .then((session) => {
      if (!session) {
        res.status(401).json({ success: false, error: "Authentication required" });
        return;
      }
      req.serverSession = session;
      next();
    })
    .catch((err) => next(err));
}

export function requirePermission(permission: PermissionId) {
  return (req: any, res: any, next: any) => {
    const token = req?.headers?.["x-session-token"];
    const normalizedToken = typeof token === "string" ? token : Array.isArray(token) ? token[0] : undefined;
    getSession(normalizedToken)
      .then((session) => {
        if (!session) {
          res.status(401).json({ success: false, error: "Authentication required" });
          return;
        }
        if (!hasServerPermission(session, permission)) {
          res.status(403).json({ success: false, error: "Insufficient permissions" });
          return;
        }
        req.serverSession = session;
        next();
      })
      .catch((err) => next(err));
  };
}

/**
 * Canonical form of an API path for authorization decisions (AUD-SEC-003).
 * Express routing is case-insensitive and tolerates a trailing slash / repeated
 * slashes by default, so permission checks must compare against the same
 * canonical form or `/API/Drone/follow` would skip the `/api/drone/follow` rule.
 */
export function normalizeApiPath(apiPath: string): string {
  let p = String(apiPath || "").trim().toLowerCase().replace(/\/{2,}/g, "/");
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

export function apiPermissionForRequest(apiPath: string, method: string, body?: any): PermissionId | null {
  const normalizedPath = normalizeApiPath(apiPath);
  const normalizedMethod = String(method || "GET").toUpperCase();
  const isWrite = normalizedMethod !== "GET" && normalizedMethod !== "HEAD";

  if (normalizedPath.startsWith("/api/admin/")) return "user_management";
  if (normalizedPath === "/api/groups") return null;
  if (normalizedPath === "/api/messages/history" || normalizedPath === "/api/messages/sync") return "user_management";
  if (normalizedPath.startsWith("/api/messages") || normalizedPath === "/api/chat-users") return null;

  if (normalizedPath.startsWith("/api/audio/")) return "broadcast_audio";
  // Operations records hold customer and pilot contact details: not for view-only users.
  if (normalizedPath.startsWith("/api/ops/") || normalizedPath.startsWith("/api/ai/")) {
    return isWrite ? "system_settings" : "access_flight_recorder";
  }
  if (normalizedPath.startsWith("/api/mapping/3d/")) return isWrite ? "system_settings" : "view_map";
  if (normalizedPath === "/api/mavlink/command") return "camera_control";
  if (normalizedPath.startsWith("/api/mavlink/fence/")) return "manage_geofences";
  if (normalizedPath.startsWith("/api/mavlink/mission/")) return "mission_planning";
  if (normalizedPath.startsWith("/api/mavlink/rally/")) return "mission_planning";
  if (normalizedPath.startsWith("/api/mavlink/mode-mapping")) return "system_settings";
  if (normalizedPath.startsWith("/api/mavlink/airframe/")) return "system_settings";
  if (normalizedPath.startsWith("/api/mavlink/failsafe/")) return isWrite ? "system_settings" : "view_telemetry";
  if (normalizedPath.startsWith("/api/mavlink/optional-hardware/")) return "system_settings";
  if (normalizedPath.startsWith("/api/mavlink/link-share")) return isWrite ? "system_settings" : "view_telemetry";
  // Per-vehicle signing keys (RI-S9b): reading fingerprints and changing keys are both vehicle setup.
  if (normalizedPath.startsWith("/api/mavlink/signing")) return "system_settings";
  if (normalizedPath.startsWith("/api/mavlink/manual-control")) return "flight_control";
  if (normalizedPath.startsWith("/api/mavlink/vehicle/action")) {
    // The action lives in the body, not the path (AUD-SEC-008).
    const action = String(body?.action || "").trim().toLowerCase();
    return action === "arm" || action === "disarm" || action === "reboot" ? "arm_disarm" : "flight_control";
  }
  if (
    normalizedPath.startsWith("/api/mavlink/params") ||
    normalizedPath.startsWith("/api/mavlink/calibration") ||
    normalizedPath.startsWith("/api/mavlink/swarm/") ||
    normalizedPath.startsWith("/api/mavlink/radio-sik/") ||
    normalizedPath.startsWith("/api/mavlink/inspector/") ||
    normalizedPath.startsWith("/api/mavlink/serial-passthrough/") ||
    normalizedPath.startsWith("/api/mavlink/rtk/") ||
    normalizedPath.startsWith("/api/mavlink/gps-inject/") ||
    normalizedPath.startsWith("/api/mavlink/dataflash/") ||
    normalizedPath.startsWith("/api/mavlink/geotag/")
  ) {
    return normalizedPath.startsWith("/api/mavlink/dataflash/") ? "access_flight_recorder" : "system_settings";
  }

  if (normalizedPath === "/api/commands/dispatch") {
    const commandType = String(body?.commandType || body?.type || "").trim().toLowerCase();
    // "abort" is an emergency recovery-mode switch (RI-S6); it keeps the stricter arm_disarm permission (AUD-SEC-008).
    if (commandType === "arm" || commandType === "disarm" || commandType === "abort") return "arm_disarm";
    if (commandType === "terminal" || commandType === "terminal_command" || commandType === "run_terminal") return "run_terminal";
    return "flight_control";
  }
  if (normalizedPath.startsWith("/api/missions")) return isWrite ? "mission_planning" : "mission_planning";
  if (normalizedPath.startsWith("/api/waypoints")) return isWrite ? "mission_planning" : "mission_planning";
  if (normalizedPath.startsWith("/api/flight-logs")) return normalizedMethod === "DELETE" ? "delete_records" : "access_flight_recorder";
  if (normalizedPath.startsWith("/api/flight-sessions")) {
    if (normalizedMethod === "DELETE") return "delete_records";
    return "access_flight_recorder";
  }
  if (normalizedPath.startsWith("/api/motor-telemetry") || normalizedPath.startsWith("/api/sensor-data")) {
    return normalizedMethod === "GET" ? "view_telemetry" : "system_settings";
  }
  if (normalizedPath.startsWith("/api/telemetry/record")) return "system_settings";
  if (normalizedPath === "/api/telemetry/streams" || normalizedPath.startsWith("/api/telemetry/streams/")) {
    return isWrite ? "flight_control" : "view_telemetry";
  }
  // Reads need camera_control too: camera settings hold the stream URL, which can
  // carry the camera's credentials, and media records hold storage paths. routes.ts
  // also gates both prefixes with camera_control; the map now says the same.
  if (normalizedPath.startsWith("/api/camera-settings")) return "camera_control";
  if (normalizedPath.startsWith("/api/airspace/") || normalizedPath.startsWith("/api/geocode") || normalizedPath.startsWith("/api/reverse-geocode")) {
    return "view_map";
  }
  // Changing the cloud backend re-points session storage; an operator could
  // otherwise plant an admin session in a project they control (AUD-SEC-004).
  if (normalizedPath === "/api/cloud/config" && isWrite) return "user_management";
  if (
    normalizedPath.startsWith("/api/backup/") ||
    normalizedPath.startsWith("/api/drive/") ||
    normalizedPath.startsWith("/api/google/") ||
    normalizedPath.startsWith("/api/cloud/") ||
    normalizedPath.startsWith("/api/debug/") ||
    normalizedPath.startsWith("/api/connections/test") ||
    // Lists local serial device names for Add Drone (opens nothing): drone setup.
    normalizedPath === "/api/serial-ports" ||
    normalizedPath.startsWith("/api/integrations/verify")
  ) {
    return "system_settings";
  }
  if (normalizedPath === "/api/drone/follow") return "flight_control";
  // Writing PX4's offboard-loss action (COM_OBL_RC_ACT) is a parameter write: vehicle setup, like /api/mavlink/params.
  if (normalizedPath === "/api/follow/px4-offboard-loss-hold") return "system_settings";
  // Critical-motor auto-LAND (owner decision 2026-12-08): cancelling the countdown flies the drone; status is telemetry.
  if (normalizedPath.startsWith("/api/motor-autoland/")) return isWrite ? "flight_control" : "view_telemetry";
  // AI target following: starting/stopping/selecting flies the vehicle; status is telemetry.
  if (normalizedPath.startsWith("/api/follow/")) return isWrite ? "flight_control" : "view_telemetry";
  if (normalizedPath === "/api/license-plates" || normalizedPath.startsWith("/api/license-plates/")) return "camera_control";
  // Per-drone geofence zones (GEOFENCE-SYNC): the Geofencing panel's own permission.
  if (normalizedPath.startsWith("/api/geofences/")) return isWrite ? "manage_geofences" : "view_map";
  if (normalizedPath.startsWith("/api/drones")) return isWrite ? "system_settings" : "view_map";
  if (normalizedPath.startsWith("/api/media")) return "camera_control";
  if (normalizedPath.startsWith("/api/backlog")) return "system_settings";
  if (normalizedPath.startsWith("/api/servo/")) return "camera_control";
  if (normalizedPath.startsWith("/api/bme688/")) return "view_telemetry";
  if (normalizedPath.startsWith("/api/stabilization/")) return isWrite ? "flight_control" : "view_telemetry";
  // GPS-denied navigation: the capability probe and configuration open the
  // vehicle link and write parameters (vehicle setup, like the inspector and
  // parameter routes); switching the EKF source set acts on a flying vehicle.
  if (normalizedPath === "/api/gps-denied/source-set") return "flight_control";
  if (normalizedPath.startsWith("/api/gps-denied/")) return "system_settings";
  if (normalizedPath.startsWith("/api/settings")) return "system_settings";
  if (normalizedPath.startsWith("/api/plugins/")) return "system_settings";
  if (normalizedPath.startsWith("/api/automation/")) return "automation_scripts";
  if (normalizedPath.startsWith("/api/operator/")) return "view_map";
  // Firmware flashing / bootloader recovery can brick a flight controller.
  if (normalizedPath.startsWith("/api/firmware/")) return "system_settings";
  // Remote link: enrolling and revoking drones' companion computers (REMOTE-LINK-1).
  if (normalizedPath.startsWith("/api/remote-link/")) return "system_settings";
  if (normalizedPath === "/api/plugins") return "system_settings";
  if (normalizedPath.startsWith("/api/sync/")) return "system_settings";
  if (normalizedPath === "/api/terminal-commands") return isWrite ? "run_terminal" : null;
  if (normalizedPath === "/api/commands" || normalizedPath.startsWith("/api/commands/")) return "view_telemetry";
  if (AUTHENTICATED_ONLY_EXACT.has(normalizedPath)) return null;
  if (AUTHENTICATED_ONLY_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))) return null;
  if (normalizedPath === "/api/app-config" || normalizedPath.startsWith("/api/app-config/")) {
    return isWrite ? "system_settings" : null;
  }
  // RI-SEC10: deny by default. A route nobody mapped needs system_settings
  // (operators and admins) rather than being open to every signed-in viewer.
  // tests/critical/routeInventory.test.ts fails when a route is left unmapped.
  return DEFAULT_UNMAPPED_PERMISSION;
}

/** Permission required for an /api path that has no explicit rule (RI-SEC10). */
export const DEFAULT_UNMAPPED_PERMISSION: PermissionId = "system_settings";

/**
 * Routes deliberately open to every authenticated user (no specific permission).
 * Each entry is a decision, not a default: chat, own session, own presets and
 * read-only app configuration.
 */
export const AUTHENTICATED_ONLY_EXACT = new Set<string>([
  "/api/groups",
  "/api/chat-users",
  "/api/runtime-config",
  "/api/health",
]);
export const AUTHENTICATED_ONLY_PREFIXES = ["/api/auth/", "/api/messages"];
