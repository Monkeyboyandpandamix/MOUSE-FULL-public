/**
 * Builds a waypoint's actionParams from the Mission Planning form fields and
 * checks them before anything is saved.
 *
 * The planner used parseInt/parseFloat directly, so a cleared or mistyped
 * field became NaN (null once saved) and the mission was only refused at
 * upload time, far from the field that caused it. These rules mirror
 * check_action_ranges in scripts/mavlink_mission.py.
 */

export interface ActionFields {
  hoverTime: string;
  patrolRadius: string;
  servoChannel: string;
  servoPwm: string;
  speedOverride: string;
  roiLat: string;
  roiLng: string;
  camTrigDistanceM: string;
  mountPitchDeg: string;
  mountRollDeg: string;
  mountYawDeg: string;
  homeLat: string;
  homeLng: string;
  homeAlt: string;
  jumpTargetSeq: string;
  jumpRepeat: string;
  conditionDelaySec: string;
  conditionYawDeg: string;
  conditionDistanceM: string;
  conditionAltM: string;
  customCommand: string;
  customP1: string;
  customP2: string;
  customP3: string;
  customP4: string;
  customP5: string;
  customP6: string;
  customP7: string;
}

export type ParamsResult = { ok: true; params: Record<string, unknown> } | { ok: false; error: string };

/** Position of this waypoint in the mission (1-based) and the mission's waypoint count after saving. */
export interface MissionPosition {
  index: number;
  count: number;
}

class FieldError extends Error {}

function num(raw: string | undefined, label: string, opts: { integer?: boolean; min?: number; max?: number; minExclusive?: boolean; blank?: number } = {}): number {
  const text = String(raw ?? "").trim();
  if (text === "") {
    if (opts.blank !== undefined) return opts.blank;
    throw new FieldError(`${label} is required`);
  }
  const n = Number(text);
  if (!Number.isFinite(n)) throw new FieldError(`${label} must be a number`);
  if (opts.integer && !Number.isInteger(n)) throw new FieldError(`${label} must be a whole number`);
  if (opts.min !== undefined && (opts.minExclusive ? n <= opts.min : n < opts.min)) {
    throw new FieldError(`${label} must be ${opts.minExclusive ? "above" : "at least"} ${opts.min}`);
  }
  if (opts.max !== undefined && n > opts.max) throw new FieldError(`${label} must be at most ${opts.max}`);
  return n;
}

export const MAX_JUMP_REPEAT = 1000;

/** Parse a waypoint altitude in metres: required, finite, 0 or more. */
export function parseWaypointAltitude(raw: string): { ok: true; value: number } | { ok: false; error: string } {
  try {
    return { ok: true, value: num(raw, "Altitude", { min: 0 }) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export function buildActionParams(action: string, f: ActionFields, pos: MissionPosition): ParamsResult {
  try {
    switch (action) {
      case "hover":
        return { ok: true, params: { hoverTime: num(f.hoverTime, "Hover time", { min: 0 }) } };
      case "patrol":
        return { ok: true, params: { patrolRadius: num(f.patrolRadius, "Patrol radius", { min: 0, minExclusive: true }) } };
      case "alert":
        return { ok: true, params: { message: "Waypoint reached" } };
      case "do_set_roi":
        return { ok: true, params: { roiLat: num(f.roiLat, "ROI latitude", { min: -90, max: 90 }), roiLng: num(f.roiLng, "ROI longitude", { min: -180, max: 180 }) } };
      case "do_set_servo":
        return {
          ok: true,
          params: {
            servoChannel: num(f.servoChannel, "Servo channel", { integer: true, min: 1, max: 32 }),
            servoPwm: num(f.servoPwm, "Servo PWM", { integer: true, min: 500, max: 2500 }),
          },
        };
      case "do_change_speed":
        return { ok: true, params: { speedMps: num(f.speedOverride, "Speed", { min: 0, minExclusive: true, max: 100 }) } };
      case "do_set_cam_trig_dist":
        return { ok: true, params: { distanceM: num(f.camTrigDistanceM, "Trigger distance", { min: 0 }) } };
      case "do_mount_control":
        return {
          ok: true,
          params: {
            pitchDeg: num(f.mountPitchDeg, "Mount pitch", { min: -180, max: 180, blank: 0 }),
            rollDeg: num(f.mountRollDeg, "Mount roll", { min: -180, max: 180, blank: 0 }),
            yawDeg: num(f.mountYawDeg, "Mount yaw", { min: -360, max: 360, blank: 0 }),
          },
        };
      case "do_set_home":
        return {
          ok: true,
          params: {
            useCurrent: 0,
            homeLat: num(f.homeLat, "Home latitude", { min: -90, max: 90 }),
            homeLng: num(f.homeLng, "Home longitude", { min: -180, max: 180 }),
            homeAlt: num(f.homeAlt, "Home altitude (AMSL)", { min: -500, max: 9000 }),
          },
        };
      case "do_jump": {
        const targetSeq = num(f.jumpTargetSeq, "Jump target", { integer: true, min: 1, max: pos.count });
        if (targetSeq === pos.index) throw new FieldError("A jump cannot target its own waypoint");
        // ArduPilot repeats a negative count forever.
        const repeatCount = num(f.jumpRepeat, "Repeat count", { integer: true, min: 0, max: MAX_JUMP_REPEAT });
        return { ok: true, params: { targetSeq, repeatCount } };
      }
      case "condition_delay":
        return { ok: true, params: { delaySec: num(f.conditionDelaySec, "Delay", { integer: true, min: 0 }) } };
      case "condition_yaw":
        return { ok: true, params: { yawDeg: num(f.conditionYawDeg, "Yaw", { min: 0, max: 360 }) } };
      case "condition_distance":
        return { ok: true, params: { distanceM: num(f.conditionDistanceM, "Distance", { min: 0 }) } };
      case "condition_change_alt":
        return { ok: true, params: { rateMps: 1, targetAltM: num(f.conditionAltM, "Target altitude", { min: 0 }) } };
      case "custom_command":
        return {
          ok: true,
          params: {
            command: num(f.customCommand, "MAV_CMD id", { integer: true, min: 0, max: 65535 }),
            param1: num(f.customP1, "Param 1", { blank: 0 }),
            param2: num(f.customP2, "Param 2", { blank: 0 }),
            param3: num(f.customP3, "Param 3", { blank: 0 }),
            param4: num(f.customP4, "Param 4", { blank: 0 }),
            param5: num(f.customP5, "Param 5", { blank: 0 }),
            param6: num(f.customP6, "Param 6", { blank: 0 }),
            param7: num(f.customP7, "Param 7", { blank: 0 }),
          },
        };
      default:
        return { ok: true, params: {} };
    }
  } catch (e) {
    if (e instanceof FieldError) return { ok: false, error: e.message };
    throw e;
  }
}
