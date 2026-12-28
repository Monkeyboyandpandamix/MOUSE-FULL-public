// What a vehicle does by itself when it loses the ground station (and,
// optionally, the pilot's RC link). The reaction has to live on the flight
// controller: once the link is gone the ground station cannot command it.
//
// Parameter names and values were checked against the ArduPilot 4.7 source
// (ArduCopter/Parameters.cpp, Rover/Parameters.cpp, ArduPlane/Parameters.cpp,
// libraries/AP_SmartRTL) and PX4 (src/modules/commander/commander_params.yaml).
//
// "Retrace" is opt-in per drone (the action chosen in the Lost-link card) and
// always runs on the vehicle itself:
// - ArduCopter / Rover: SmartRTL. The vehicle flies back along the path it
//   recorded, and falls back to the second action when the path is unusable.
// - ArduPlane (no SmartRTL): a mission return path (server/services/retrace.ts).
//   The server appends the mission's waypoints in reverse after a
//   DO_RETURN_PATH_START and sets RTL_AUTOLAND = 4, so the RTL that
//   FS_LONG_ACTN = 1 starts rejoins that path at the closest leg.
// - PX4: native RTL_TYPE = 2, Return follows the mission path backwards (or
//   forward to the mission's landing); nothing is uploaded.
// Owner decision 2026-12-08: retrace for ArduPlane and PX4 as well as Copter.
//
// The ArduPilot GCS failsafe only arms after it has heard a ground-station
// heartbeat (MAV_GCS_SYSID, default 255); the telemetry stream sends one
// (scripts/mavlink_telemetry_stream.py).

import type { AutopilotId } from "../hal";

export type LostLinkAction = "retrace_then_rtl" | "retrace_then_land" | "rtl" | "land";
export const LOST_LINK_ACTIONS: LostLinkAction[] = ["retrace_then_rtl", "retrace_then_land", "rtl", "land"];
export type VehicleClass = "copter" | "rover" | "plane";

export interface LostLinkOptions {
  action: LostLinkAction;
  /** Seconds without a ground-station heartbeat before acting. */
  gcsTimeoutS: number;
  /** Also act on loss of the pilot's RC link. */
  rcLoss: boolean;
  /**
   * A pilot holds an RC transmitter. When false (the default), a GCS loss is
   * acted on in every mode; ArduCopter's default would otherwise ignore it in
   * pilot-controlled modes (Loiter, AltHold...) even with nobody on the sticks.
   */
  pilotHasRc: boolean;
}

/** How "retrace" is done on this vehicle (null: no retrace in this plan). */
export type RetraceMethod = "smartrtl" | "plane-return-path" | "px4-mission-reverse";

export interface LostLinkPlan {
  vehicle: VehicleClass;
  autopilot: AutopilotId;
  /** Values to write. FS_OPTIONS, when present, is a bitmask computed from the current value. */
  params: Record<string, number>;
  /** Parameters whose current value is needed first (read-modify-write). */
  needsCurrent: string[];
  retraceSupported: boolean;
  retraceMethod: RetraceMethod | null;
  /** What the vehicle will do, in words, for the operator. */
  summary: string;
  notes: string[];
}

// MAV_TYPE values (MAVLink common.xml).
const COPTER_TYPES = new Set([2, 3, 4, 13, 14, 15, 29, 35]);
const ROVER_TYPES = new Set([10, 11]);
const PLANE_TYPES = new Set([1, 16, 19, 20, 21, 22, 23, 24, 25]);

/** MAV_TYPE_VTOL_* (19-25): fixed-wing with lift rotors. */
export function isVtolMavType(mavType: number | null | undefined): boolean {
  return mavType != null && mavType >= 19 && mavType <= 25;
}

export function vehicleClassFromMavType(mavType: number | null | undefined): VehicleClass | null {
  if (mavType == null) return null;
  if (COPTER_TYPES.has(mavType)) return "copter";
  if (ROVER_TYPES.has(mavType)) return "rover";
  if (PLANE_TYPES.has(mavType)) return "plane";
  return null;
}

/** ArduCopter FS_OPTIONS bit 4: continue in pilot-controlled modes on GCS failsafe. */
export const COPTER_FS_OPT_GCS_CONTINUE_PILOT = 1 << 4;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(v)));
const SRTL_POINTS = 300; // ArduPilot default; range 0-500.

export function parseLostLinkOptions(body: any): { ok: true; options: LostLinkOptions } | { ok: false; error: string } {
  const action = String(body?.action ?? "retrace_then_rtl");
  if (!(LOST_LINK_ACTIONS as string[]).includes(action)) {
    return { ok: false, error: `action must be one of ${LOST_LINK_ACTIONS.join(", ")}` };
  }
  const t = body?.gcsTimeoutS === undefined ? 5 : Number(body.gcsTimeoutS);
  if (!Number.isFinite(t) || t < 2 || t > 120) return { ok: false, error: "gcsTimeoutS must be a number from 2 to 120" };
  return {
    ok: true,
    options: {
      action: action as LostLinkAction,
      gcsTimeoutS: t,
      rcLoss: body?.rcLoss !== false,
      pilotHasRc: body?.pilotHasRc === true,
    },
  };
}

/** The parameter plan for one vehicle, or an error when the vehicle is not supported. */
export function planLostLink(
  autopilot: AutopilotId | null,
  vehicle: VehicleClass | null,
  o: LostLinkOptions,
  extra: { vtol?: boolean } = {},
): { ok: true; plan: LostLinkPlan } | { ok: false; error: string } {
  if (!autopilot) return { ok: false, error: "Could not identify the autopilot (no flight-controller heartbeat)" };
  if (!vehicle) return { ok: false, error: "Unsupported vehicle type for a lost-link failsafe (copter, rover or plane)" };
  const retrace = o.action === "retrace_then_rtl" || o.action === "retrace_then_land";
  const land = o.action === "land" || o.action === "retrace_then_land";
  if (retrace && extra.vtol) {
    return {
      ok: false,
      error:
        "Route retrace is not supported on VTOL aircraft (a VTOL return may switch to hover modes the retrace does not cover). " +
        "Choose 'Return home directly' or 'Land'.",
    };
  }
  const notes: string[] = [];
  const params: Record<string, number> = {};
  const needsCurrent: string[] = [];

  if (autopilot === "px4") {
    if (vehicle === "rover") return { ok: false, error: "PX4 rover lost-link setup is not supported here" };
    if (o.action === "retrace_then_land") {
      return {
        ok: false,
        error:
          "PX4 cannot 'retrace, else land': when there is no mission to follow back, its Return flies straight home. " +
          "Choose 'Retrace path, else RTL' or 'Land'.",
      };
    }
    const act = land ? 3 : 2; // NAV_DLL_ACT / NAV_RCL_ACT: 2 Return, 3 Land
    params.NAV_DLL_ACT = act;
    params.COM_DL_LOSS_T = clamp(o.gcsTimeoutS, 5, 300);
    if (o.rcLoss) params.NAV_RCL_ACT = act;
    if (retrace) {
      // RTL_TYPE 2: Return follows the mission path, backwards from the last item
      // reached (or forward to a planned mission landing); no mission: direct.
      params.RTL_TYPE = 2;
      notes.push(
        "PX4 retraces the mission path, not every metre flown: Return (RTL_TYPE 2) flies the mission backwards from the last " +
          "waypoint reached and lands at home; with a mission landing it flies forward to that landing; with no mission it returns directly.",
      );
      notes.push("RTL_TYPE applies to every Return (battery, RC loss, the Return button), not only to a lost link.");
    }
    if (o.gcsTimeoutS < 5) notes.push("PX4's shortest data-link timeout is 5 s.");
    return {
      ok: true,
      plan: {
        vehicle, autopilot, params, needsCurrent, retraceSupported: retrace, retraceMethod: retrace ? "px4-mission-reverse" : null, notes,
        summary:
          `On loss of the ground link for ${params.COM_DL_LOSS_T} s: ` +
          (retrace ? "return along the mission path (if there is no mission: return home directly)" : land ? "land" : "return home") +
          (o.rcLoss ? "; the same on RC loss." : "."),
      },
    };
  }

  // ArduPilot
  if (vehicle === "copter") {
    // FS_GCS_ENABLE: 1 RTL, 3 SmartRTL or RTL, 4 SmartRTL or Land, 5 Land
    params.FS_GCS_ENABLE = retrace ? (land ? 4 : 3) : land ? 5 : 1;
    params.FS_GCS_TIMEOUT = clamp(o.gcsTimeoutS, 2, 120);
    // FS_THR_ENABLE: 1 RTL, 3 Land, 4 SmartRTL or RTL, 5 SmartRTL or Land
    if (o.rcLoss) params.FS_THR_ENABLE = retrace ? (land ? 5 : 4) : land ? 3 : 1;
    if (retrace) params.SRTL_POINTS = SRTL_POINTS;
    if (!o.pilotHasRc) {
      needsCurrent.push("FS_OPTIONS");
      notes.push("FS_OPTIONS bit 4 is cleared so a GCS loss is acted on in every mode, not ignored in Loiter/AltHold.");
    }
  } else if (vehicle === "rover") {
    params.FS_GCS_ENABLE = 1;
    params.FS_TIMEOUT = clamp(o.gcsTimeoutS, 1, 100);
    // FS_ACTION: 1 RTL, 2 Hold, 3 SmartRTL or RTL, 4 SmartRTL or Hold
    params.FS_ACTION = retrace ? (land ? 4 : 3) : land ? 2 : 1;
    if (o.rcLoss) params.FS_THR_ENABLE = 1;
    if (retrace) params.SRTL_POINTS = SRTL_POINTS;
    if (land) notes.push("A rover holds position where a copter would land.");
  } else {
    if (o.action === "retrace_then_land") {
      return {
        ok: false,
        error:
          "ArduPlane cannot 'retrace, else land': a fixed-wing landing needs a planned approach. " +
          "Choose 'Retrace path, else RTL' (it ends circling over home) or 'Land' (AUTOLAND).",
      };
    }
    params.FS_GCS_ENABL = 1; // heartbeat
    params.FS_LONG_TIMEOUT = clamp(o.gcsTimeoutS, 1, 300);
    params.FS_LONG_ACTN = land ? 5 : 1; // 1 RTL, 5 AUTOLAND
    if (o.rcLoss) params.THR_FAILSAFE = 1;
    if (retrace) {
      // 4: every RTL switches to AUTO and rejoins the mission's DO_RETURN_PATH_START path.
      params.RTL_AUTOLAND = 4;
      needsCurrent.push("RTL_AUTOLAND", "WP_RADIUS", "WP_LOITER_RAD");
      notes.push(
        "Applying appends a return path to the vehicle's mission (its waypoints in reverse, plain waypoints at least one turn " +
          "diameter apart, then a loiter over home) and reads it back. Your own mission items are kept exactly as they are.",
      );
      notes.push("Apply again after every mission upload: a new mission replaces the return path.");
      notes.push("RTL_AUTOLAND 4 applies to every RTL (battery failsafe, the RTL button), not only to a lost link.");
      notes.push("ArduPlane retraces the mission path, not every metre flown: on a flight without a mission it returns home directly.");
    }
    if (land) notes.push("AUTOLAND needs a takeoff direction recorded by ArduPlane's auto-takeoff; check the ArduPlane docs for your version.");
  }

  const retraceSupported = retrace;
  const retraceMethod: RetraceMethod | null = retrace ? (vehicle === "plane" ? "plane-return-path" : "smartrtl") : null;
  const first =
    retrace && vehicle === "plane"
      ? "follow the mission's return path back to home and circle there"
      : retrace
        ? "retrace the flown path home"
        : land && vehicle === "rover" ? "hold" : land ? "land" : "return home";
  const fallback =
    retrace && vehicle === "plane"
      ? "return home directly"
      : retrace ? (land ? (vehicle === "rover" ? "hold" : "land") : "return home directly") : null;
  return {
    ok: true,
    plan: {
      vehicle, autopilot: "ardupilot", params, needsCurrent, retraceSupported, retraceMethod, notes,
      summary:
        `On loss of the ground link for ${params.FS_GCS_TIMEOUT ?? params.FS_TIMEOUT ?? params.FS_LONG_TIMEOUT} s: ${first}` +
        (fallback ? ` (if the ${vehicle === "plane" ? "return path is missing" : "recorded path is unusable"}: ${fallback})` : "") +
        (o.rcLoss ? "; the same on RC loss." : "."),
    },
  };
}

/** FS_OPTIONS with bit 4 cleared (other bits kept). */
export function copterFsOptions(current: number): number {
  const v = Number.isFinite(current) ? Math.trunc(current) : 0;
  return v & ~COPTER_FS_OPT_GCS_CONTINUE_PILOT;
}

/** Does the vehicle's current configuration match the plan? (for status) */
export function planMatches(plan: LostLinkPlan, current: Record<string, number | null>): string[] {
  const mismatches: string[] = [];
  for (const [k, v] of Object.entries(plan.params)) {
    if (current[k] === null || current[k] === undefined || Math.abs(Number(current[k]) - v) > 1e-6) mismatches.push(k);
  }
  if (plan.needsCurrent.includes("FS_OPTIONS")) {
    const fo = current.FS_OPTIONS;
    if (fo == null || (Math.trunc(fo) & COPTER_FS_OPT_GCS_CONTINUE_PILOT) !== 0) mismatches.push("FS_OPTIONS");
  }
  return mismatches;
}

/**
 * LOST-LINK-b: ArduPilot's GCS failsafe only counts heartbeats from the system
 * IDs it treats as a ground station: MAV_GCS_SYSID (default 255), or the range
 * MAV_GCS_SYSID..MAV_GCS_SYSID_HI when MAV_GCS_SYSID_HI is greater than it
 * (libraries/GCS_MAVLink/GCS.cpp). Older firmware calls the first SYSID_MYGCS.
 * The server's bridges and telemetry stream send as system 255. If the vehicle
 * does not accept 255, our heartbeats never arm its failsafe: say so.
 */
export const SERVER_GCS_SYSID = 255;

export interface GcsHeartbeatCheck {
  /** null: could not be read. */
  accepted: boolean | null;
  sysid: number | null;
  sysidHigh: number | null;
  warning: string | null;
}

export function gcsSysidAccepts(sysid: number, sysidHigh: number | null, ours = SERVER_GCS_SYSID): boolean {
  if (sysidHigh === null || !(sysidHigh > sysid)) return sysid === ours;
  return ours >= sysid && ours <= sysidHigh;
}

export function checkGcsHeartbeat(sysid: number | null, sysidHigh: number | null): GcsHeartbeatCheck {
  if (sysid === null || !Number.isFinite(sysid)) {
    return {
      accepted: null,
      sysid: null,
      sysidHigh,
      warning:
        "Could not read MAV_GCS_SYSID: check that it is 255 (or a range including 255), or the vehicle will not count this server's heartbeats and its ground-link failsafe will never arm.",
    };
  }
  const id = Math.trunc(sysid);
  const hi = sysidHigh === null || !Number.isFinite(sysidHigh) ? null : Math.trunc(sysidHigh);
  if (gcsSysidAccepts(id, hi)) return { accepted: true, sysid: id, sysidHigh: hi, warning: null };
  const which = hi !== null && hi > id ? `${id}-${hi}` : String(id);
  return {
    accepted: false,
    sysid: id,
    sysidHigh: hi,
    warning:
      `The vehicle treats only system ID ${which} as its ground station (MAV_GCS_SYSID), but this server sends heartbeats as ${SERVER_GCS_SYSID}. ` +
      "Its ground-link failsafe will not arm from this server's telemetry stream, so lost-link return will not trigger when this server's link drops. " +
      `Set MAV_GCS_SYSID to ${SERVER_GCS_SYSID} (or MAV_GCS_SYSID_HI to include it) if this server is the ground station; check first what your other ground stations use.`,
  };
}
