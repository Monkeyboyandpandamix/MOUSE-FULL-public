/**
 * RI-S8: build the reversed mission used by the "backtrace" command.
 *
 * Only positioned navigation waypoints are retraced. DO_* / CONDITION_* items
 * (servo, camera, ROI, jump, speed, delays), RTL and the home item are dropped:
 * replaying them backwards would fire actuators or jump to stale indices.
 * Takeoff and land items become plain waypoints at their recorded altitude, so the
 * reversed path never starts with a takeoff or lands part-way through.
 */
export const BACKTRACE_NAV_ACTIONS = new Set([
  "flythrough",
  "waypoint",
  "spline_waypoint",
  "hover",
  "loiter_turns",
  "takeoff",
  "land",
]);

export interface BacktraceWaypoint {
  order: number;
  lat: number;
  lng: number;
  altitude: number;
  action: string;
  actionParams: Record<string, unknown>;
  current: number;
  autocontinue: number;
}

export function buildBacktraceMission(fcWaypoints: unknown[]): BacktraceWaypoint[] {
  const nav = (Array.isArray(fcWaypoints) ? fcWaypoints : []).filter((wp: any) => {
    const action = String(wp?.action || "flythrough").toLowerCase();
    if (!BACKTRACE_NAV_ACTIONS.has(action)) return false;
    const lat = Number(wp?.lat);
    const lng = Number(wp?.lng);
    const alt = Number(wp?.altitude ?? wp?.alt);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(alt)) return false;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
    if (lat === 0 && lng === 0) return false;
    return true;
  });
  return nav
    .slice()
    .reverse()
    .map((wp: any, idx: number) => {
      const action = String(wp.action || "flythrough").toLowerCase();
      const keep = action === "hover" || action === "loiter_turns" || action === "spline_waypoint";
      return {
        order: idx + 1,
        lat: Number(wp.lat),
        lng: Number(wp.lng),
        altitude: Number(wp.altitude ?? wp.alt),
        action: keep ? action : "flythrough",
        actionParams: keep && wp?.actionParams && typeof wp.actionParams === "object" ? wp.actionParams : {},
        current: idx === 0 ? 1 : 0,
        autocontinue: 1,
      };
    });
}
