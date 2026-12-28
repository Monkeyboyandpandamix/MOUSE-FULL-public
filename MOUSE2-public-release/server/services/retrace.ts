// Lost-link route retrace for ArduPlane (LOST-LINK-b, owner decision 2026-12-08).
//
// ArduPlane has no SmartRTL. Its native way to come home along a planned path
// is a mission "return path": a DO_RETURN_PATH_START item followed by the
// waypoints to fly home. With RTL_AUTOLAND = 4, every RTL (including the one
// FS_LONG_ACTN = 1 starts on a lost ground link) switches to AUTO and rejoins
// that path at the leg closest to the aircraft (AP_Mission::
// jump_to_closest_mission_leg, ArduPlane/mode_rtl.cpp, ArduPilot 4.7).
//
// This module builds that return path from the vehicle's own mission: the
// positioned waypoints in reverse order, as plain fly-through waypoints (no
// hover, no loiter, no zero-length legs, legs at least one turn diameter long),
// ending with a leg home and an unlimited loiter over home, which is what
// ArduPlane's own RTL does. Everything lives on the vehicle, so it works with
// no ground link at all; the server only writes it while the vehicle is
// disarmed and reads it back.
//
// The operator's items are kept exactly as they are (raw MISSION_ITEM_INT
// fields, scripts/mavlink_retrace_mission.py); the return path is appended.

/** One mission item as MISSION_ITEM_INT carries it. x/y: degrees * 1e7. null: NaN. */
export interface RawMissionItem {
  seq: number;
  frame: number;
  command: number;
  params: Array<number | null>;
  x: number;
  y: number;
  z: number | null;
  autocontinue: number;
}

export interface HomePosition {
  lat: number;
  lng: number;
  /** AMSL metres. */
  altitude: number;
}

// MAV_CMD (common.xml)
export const CMD = {
  NAV_WAYPOINT: 16,
  NAV_LOITER_UNLIM: 17,
  NAV_LOITER_TURNS: 18,
  NAV_LOITER_TIME: 19,
  NAV_RETURN_TO_LAUNCH: 20,
  NAV_LAND: 21,
  NAV_TAKEOFF: 22,
  NAV_LOITER_TO_ALT: 31,
  NAV_SPLINE_WAYPOINT: 82,
  NAV_VTOL_TAKEOFF: 84,
  NAV_VTOL_LAND: 85,
  DO_RETURN_PATH_START: 188,
  DO_LAND_START: 189,
} as const;

// MAV_FRAME (common.xml)
export const FRAME = {
  GLOBAL: 0,
  MISSION: 2,
  GLOBAL_RELATIVE_ALT: 3,
  GLOBAL_INT: 5,
  GLOBAL_RELATIVE_ALT_INT: 6,
  GLOBAL_TERRAIN_ALT: 10,
  GLOBAL_TERRAIN_ALT_INT: 11,
} as const;

/** Positioned items whose location the aircraft flew through or around. */
const RETRACE_SOURCE_COMMANDS = new Set<number>([
  CMD.NAV_WAYPOINT, CMD.NAV_LOITER_UNLIM, CMD.NAV_LOITER_TURNS, CMD.NAV_LOITER_TIME,
  CMD.NAV_LOITER_TO_ALT, CMD.NAV_SPLINE_WAYPOINT,
]);

/** Items that make an appended return path wrong or ambiguous: refused, never worked around. */
const REFUSED_COMMANDS: Record<number, string> = {
  [CMD.NAV_LAND]: "a landing (NAV_LAND)",
  [CMD.NAV_VTOL_LAND]: "a VTOL landing",
  [CMD.NAV_VTOL_TAKEOFF]: "a VTOL takeoff",
  [CMD.DO_LAND_START]: "a landing sequence (DO_LAND_START)",
  [CMD.DO_RETURN_PATH_START]: "its own return path (DO_RETURN_PATH_START)",
};

/** Lowest return-path altitude (m above home or terrain). */
export const PLANE_RETRACE_MIN_ALT_M = 30;

export interface PlaneRetraceOptions {
  /** Shortest leg kept, metres. */
  minLegM: number;
  minAltM?: number;
}

/**
 * Shortest leg for a fixed-wing: one turn diameter (2 x WP_LOITER_RAD) or the
 * waypoint acceptance radius (WP_RADIUS), whichever is larger. Shorter legs
 * make the aircraft circle back to a waypoint it overshot.
 */
export function planeMinLegM(wpRadius: number, loiterRadius: number): number {
  return Math.max(Math.abs(wpRadius), 2 * Math.abs(loiterRadius), 50);
}

export function metresBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const isAmsl = (frame: number) => frame === FRAME.GLOBAL || frame === FRAME.GLOBAL_INT;
const isTerrain = (frame: number) => frame === FRAME.GLOBAL_TERRAIN_ALT || frame === FRAME.GLOBAL_TERRAIN_ALT_INT;
/** MISSION_ITEM_INT frames are sent as their plain equivalents (ArduPilot answers in those). */
const plainFrame = (frame: number) =>
  frame === FRAME.GLOBAL_INT ? FRAME.GLOBAL : frame === FRAME.GLOBAL_RELATIVE_ALT_INT ? FRAME.GLOBAL_RELATIVE_ALT : frame === FRAME.GLOBAL_TERRAIN_ALT_INT ? FRAME.GLOBAL_TERRAIN_ALT : frame;

/**
 * Splits off a return path this module appended earlier: a trailing
 * DO_RETURN_PATH_START followed only by plain waypoints and one final
 * unlimited loiter. Anything else is the operator's and stays in `base`.
 */
export function splitOwnReturnPath(items: RawMissionItem[]): { base: RawMissionItem[]; section: RawMissionItem[] | null } {
  for (let i = items.length - 1; i >= 1; i--) {
    if (items[i].command !== CMD.DO_RETURN_PATH_START) continue;
    const rest = items.slice(i + 1);
    const last = rest[rest.length - 1];
    const ok =
      rest.length >= 2 &&
      last.command === CMD.NAV_LOITER_UNLIM &&
      rest.slice(0, -1).every((it) => it.command === CMD.NAV_WAYPOINT);
    return ok ? { base: items.slice(0, i), section: items.slice(i) } : { base: items, section: null };
  }
  return { base: items, section: null };
}

export interface ReturnPathPoint {
  lat: number;
  lng: number;
  alt: number;
  frame: number;
}

export type PlaneRetraceResult =
  | { ok: true; section: RawMissionItem[]; points: ReturnPathPoint[]; home: ReturnPathPoint }
  | { ok: false; error: string };

/**
 * The return path for an ArduPlane mission `base` (seq 0 = home, as ArduPilot
 * keeps it). Pure: the same base and options always give the same items.
 */
export function buildPlaneReturnPath(base: RawMissionItem[], home: HomePosition | null, o: PlaneRetraceOptions): PlaneRetraceResult {
  const minAlt = o.minAltM ?? PLANE_RETRACE_MIN_ALT_M;
  if (!home || !Number.isFinite(home.lat) || !Number.isFinite(home.lng) || (home.lat === 0 && home.lng === 0)) {
    return { ok: false, error: "The vehicle has no home position yet (wait for a GPS fix): the return path ends over home" };
  }
  if (!(o.minLegM > 0)) return { ok: false, error: "minimum leg length must be positive" };

  const points: ReturnPathPoint[] = [];
  for (const it of base.slice(1)) {
    const refused = REFUSED_COMMANDS[it.command];
    if (refused) {
      return {
        ok: false,
        error:
          `The mission already has ${refused}. A return path appended after it would be flown in the wrong place ` +
          "or replace your landing; plan the return in the mission itself, or choose 'Return home directly'.",
      };
    }
    if (!RETRACE_SOURCE_COMMANDS.has(it.command)) continue;
    if (it.frame === FRAME.MISSION) continue;
    const lat = it.x / 1e7;
    const lng = it.y / 1e7;
    const z = it.z;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || (it.x === 0 && it.y === 0) || z === null || !Number.isFinite(z)) continue;
    const frame = plainFrame(it.frame);
    if (frame !== FRAME.GLOBAL && frame !== FRAME.GLOBAL_RELATIVE_ALT && frame !== FRAME.GLOBAL_TERRAIN_ALT) {
      return { ok: false, error: `Mission item ${it.seq} uses altitude frame ${it.frame}, which the return path does not handle` };
    }
    const floor = isAmsl(frame) ? home.altitude + minAlt : minAlt;
    points.push({ lat, lng, alt: Math.max(z, floor), frame });
  }
  if (points.length === 0) {
    return { ok: false, error: "The vehicle's mission has no waypoints to retrace: upload the flight's mission first" };
  }

  // Reverse, then keep only legs a fixed-wing can fly: no zero-length or short legs.
  const reversed = points.slice().reverse();
  const kept: ReturnPathPoint[] = [reversed[0]];
  for (const p of reversed.slice(1)) {
    if (metresBetween(kept[kept.length - 1], p) >= o.minLegM) kept.push(p);
  }
  // The last leg goes home: drop a final waypoint too close to home.
  while (kept.length > 1 && metresBetween(kept[kept.length - 1], home) < o.minLegM) kept.pop();
  if (kept.length === 1 && metresBetween(kept[0], home) < o.minLegM) {
    return { ok: false, error: `Every mission waypoint is within ${Math.round(o.minLegM)} m of home: a plain return home is the same route` };
  }

  const last = kept[kept.length - 1];
  const lastRel = isAmsl(last.frame) ? last.alt - home.altitude : last.alt;
  const homePoint: ReturnPathPoint = { lat: home.lat, lng: home.lng, alt: Math.max(minAlt, Math.round(lastRel * 10) / 10), frame: FRAME.GLOBAL_RELATIVE_ALT };

  const e7 = (deg: number) => Math.round(deg * 1e7);
  const section: RawMissionItem[] = [
    // Frame 0: ArduPilot stores and reports location-less DO_ items as MAV_FRAME_GLOBAL
    // (seen in ArduPlane 4.7.3 SITL), and the read-back must match what was sent.
    { seq: 0, frame: FRAME.GLOBAL, command: CMD.DO_RETURN_PATH_START, params: [0, 0, 0, 0], x: 0, y: 0, z: 0, autocontinue: 1 },
    ...kept.map((p) => ({
      seq: 0, frame: p.frame, command: CMD.NAV_WAYPOINT, params: [0, 0, 0, 0], x: e7(p.lat), y: e7(p.lng), z: p.alt, autocontinue: 1,
    })),
    // Over home: loiter at WP_LOITER_RAD (radius 0) until the link returns or another failsafe acts.
    {
      seq: 0, frame: FRAME.GLOBAL_RELATIVE_ALT, command: CMD.NAV_LOITER_UNLIM, params: [0, 0, 0, 0],
      x: e7(homePoint.lat), y: e7(homePoint.lng), z: homePoint.alt, autocontinue: 1,
    },
  ];
  return { ok: true, section, points: kept, home: homePoint };
}

/** The vehicle's mission with a fresh return path (any earlier one of ours replaced). */
export function missionWithReturnPath(items: RawMissionItem[], home: HomePosition | null, o: PlaneRetraceOptions) {
  const { base } = splitOwnReturnPath(items);
  const r = buildPlaneReturnPath(base, home, o);
  if (!r.ok) return r;
  const mission = [...base, ...r.section].map((it, seq) => ({ ...it, seq }));
  return { ok: true as const, mission, points: r.points, home: r.home, baseCount: base.length };
}

const close = (a: number | null, b: number | null) =>
  a === null || b === null ? a === b : Math.abs(a - b) <= 1e-3 * Math.max(1, Math.abs(a));

export function sameItem(a: RawMissionItem, b: RawMissionItem): boolean {
  return (
    plainFrame(a.frame) === plainFrame(b.frame) && a.command === b.command && a.x === b.x && a.y === b.y &&
    close(a.z, b.z) && a.params.every((p, i) => close(p, b.params[i] ?? null))
  );
}

export interface PlaneReturnPathStatus {
  /** The mission ends with a return path built from its current waypoints. */
  ready: boolean;
  present: boolean;
  waypoints: number;
  error: string | null;
}

/** Does the vehicle's mission carry an up-to-date return path? */
export function planeReturnPathStatus(items: RawMissionItem[], home: HomePosition | null, o: PlaneRetraceOptions): PlaneReturnPathStatus {
  const { base, section } = splitOwnReturnPath(items);
  const want = buildPlaneReturnPath(base, home, o);
  if (!want.ok) return { ready: false, present: section !== null, waypoints: 0, error: want.error };
  if (!section) {
    return { ready: false, present: false, waypoints: 0, error: "The vehicle's mission has no return path: apply again (after every mission upload)" };
  }
  const same = section.length === want.section.length && section.every((it, i) => sameItem(it, want.section[i]));
  return {
    ready: same,
    present: true,
    waypoints: section.length - 2,
    error: same ? null : "The return path no longer matches the mission's waypoints: apply again",
  };
}

/** PX4 RTL_TYPE 2 follows the mission: what it will do with the mission on the vehicle now. */
export interface Px4MissionRouteStatus {
  positionItems: number;
  hasLanding: boolean;
  note: string;
}

export function px4MissionRouteStatus(items: RawMissionItem[]): Px4MissionRouteStatus {
  const positioned = items.filter(
    (it) => RETRACE_SOURCE_COMMANDS.has(it.command) || it.command === CMD.NAV_TAKEOFF || it.command === CMD.NAV_LAND,
  ).length;
  const hasLanding = items.some((it) => it.command === CMD.DO_LAND_START || it.command === CMD.NAV_LAND);
  const note =
    positioned === 0
      ? "No mission on the vehicle: Return flies straight home (PX4 falls back to a direct return)."
      : hasLanding
        ? "The mission has a landing: Return flies the mission forward to that landing (PX4 RTL_TYPE 2)."
        : "Return flies the mission backwards from the last waypoint reached, then lands at home.";
  return { positionItems: positioned, hasLanding, note };
}
