/**
 * Autopilot capability detection (HAL).
 *
 * What differs between autopilots for mission handling is declared once, in
 * autopilot-capabilities.json. The pymavlink mission bridge enforces those
 * rules (it decides from the vehicle's own heartbeat at upload time); this
 * module only describes them, so the server, the fake adapter and the UI read
 * the same answer. tests/python/test_hal_capabilities.py fails if the bridge
 * and the table disagree. Nothing here re-implements mission validation.
 */
import table from "./autopilot-capabilities.json";

export type AutopilotId = "ardupilot" | "px4" | "generic";

export interface AutopilotCapabilities {
  id: AutopilotId;
  label: string;
  /** MAV_AUTOPILOT values that identify this autopilot in a HEARTBEAT. */
  mavAutopilot: readonly number[];
  /** The `autopilot` value the mission bridge's offline validate expects. */
  bridgeAutopilot: "ardupilot" | "px4" | "generic";
  /** Mission seq 0 is the autopilot's home: the bridge sends a placeholder there and skips it on download. */
  missionSeq0IsHome: boolean;
  /** MAV_CMD_CONDITION_CHANGE_ALT mission items are refused before upload. */
  refusesConditionChangeAlt: boolean;
  /** Mission seq of planner waypoint n (1-based) is n + doJumpSeqOffset; used for DO_JUMP targets. */
  doJumpSeqOffset: number;
  /**
   * The fence and rally bridges speak ArduPilot's FENCE_POINT / RALLY_POINT protocol and
   * FENCE_* / RALLY_* parameters. False: they refuse before sending anything (PX4 keeps
   * fences and rally points as missions, which the bridges do not implement).
   */
  legacyFenceRally: boolean;
}

/** MAV_AUTOPILOT_INVALID: sent by GCSs, gimbals and cameras, never by a flight controller. */
export const MAV_AUTOPILOT_INVALID = 8;

const CAPABILITIES: Readonly<Record<AutopilotId, AutopilotCapabilities>> = Object.freeze(
  Object.fromEntries(
    (Object.keys(table.autopilots) as AutopilotId[]).map((id) => {
      const raw = (table.autopilots as Record<string, any>)[id];
      const caps: AutopilotCapabilities = Object.freeze({
        id,
        label: String(raw.label),
        mavAutopilot: Object.freeze([...(raw.mavAutopilot as number[])]),
        bridgeAutopilot: raw.bridgeAutopilot === "ardupilot" || raw.bridgeAutopilot === "px4" ? raw.bridgeAutopilot : "generic",
        missionSeq0IsHome: raw.missionSeq0IsHome === true,
        refusesConditionChangeAlt: raw.refusesConditionChangeAlt === true,
        doJumpSeqOffset: Number(raw.doJumpSeqOffset),
        legacyFenceRally: raw.legacyFenceRally === true,
      });
      return [id, caps];
    }),
  ) as Record<AutopilotId, AutopilotCapabilities>,
);

export const CAPABILITY_TABLE_VERSION: number = table.schemaVersion;

export function capabilitiesFor(id: AutopilotId): AutopilotCapabilities {
  return CAPABILITIES[id] ?? CAPABILITIES.generic;
}

export function allCapabilities(): AutopilotCapabilities[] {
  return Object.values(CAPABILITIES);
}

/**
 * Autopilot from a HEARTBEAT's `autopilot` field. Returns null for a heartbeat
 * that does not come from a flight controller (MAV_AUTOPILOT_INVALID, missing,
 * non-numeric): capabilities must never be guessed from a GCS or camera.
 * Any other flight controller is "generic".
 */
export function autopilotFromHeartbeat(mavAutopilot: unknown): AutopilotId | null {
  if (mavAutopilot === null || mavAutopilot === undefined || mavAutopilot === "") return null;
  const n = Number(mavAutopilot);
  if (!Number.isInteger(n) || n < 0 || n === MAV_AUTOPILOT_INVALID) return null;
  for (const caps of Object.values(CAPABILITIES)) {
    if (caps.mavAutopilot.includes(n)) return caps.id;
  }
  return "generic";
}

/** Mission seq a DO_JUMP to planner waypoint `target` (1-based) is sent as. */
export function jumpTargetToSeq(caps: AutopilotCapabilities, target: number): number {
  return target + caps.doJumpSeqOffset;
}

/** Planner waypoint number (1-based) of a DO_JUMP read back with seq `seq`. */
export function seqToJumpTarget(caps: AutopilotCapabilities, seq: number): number {
  return seq - caps.doJumpSeqOffset;
}

/** Mission items the vehicle holds for `waypointCount` planner waypoints. */
export function missionItemCount(caps: AutopilotCapabilities, waypointCount: number): number {
  return waypointCount + (caps.missionSeq0IsHome ? 1 : 0);
}

/**
 * MAV_PROTOCOL_CAPABILITY bits (AUTOPILOT_VERSION.capabilities) and their names.
 * What a vehicle says it supports; a vehicle that never answered has no flags
 * (null), which is not the same as "supports nothing".
 */
export const MAV_PROTOCOL_CAPABILITY_FLAGS: ReadonlyArray<readonly [number, string]> = Object.freeze([
  [1, "MISSION_FLOAT"],
  [2, "PARAM_FLOAT"],
  [4, "MISSION_INT"],
  [8, "COMMAND_INT"],
  [16, "PARAM_ENCODE_BYTEWISE"],
  [32, "FTP"],
  [64, "SET_ATTITUDE_TARGET"],
  [128, "SET_POSITION_TARGET_LOCAL_NED"],
  [256, "SET_POSITION_TARGET_GLOBAL_INT"],
  [512, "TERRAIN"],
  [2048, "FLIGHT_TERMINATION"],
  [4096, "COMPASS_CALIBRATION"],
  [8192, "MAVLINK2"],
  [16384, "MISSION_FENCE"],
  [32768, "MISSION_RALLY"],
  [131072, "PARAM_ENCODE_C_CAST"],
] as const);

/** Flag names set in a MAV_PROTOCOL_CAPABILITY bitmask; null when there is no (numeric) bitmask. */
export function protocolCapabilityFlags(bitmask: unknown): string[] | null {
  if (bitmask === null || bitmask === undefined || bitmask === "") return null;
  const n = Number(bitmask);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return null;
  // The field is uint64; the bits named here all fit below 2^31, so test them without 32-bit truncation.
  return MAV_PROTOCOL_CAPABILITY_FLAGS.filter(([bit]) => Math.floor(n / bit) % 2 === 1).map(([, name]) => name);
}

/**
 * The autopilot named in a request body ("ardupilot", "px4", "generic"), or
 * null when absent/unknown. Matches what /mission/validate always accepted.
 */
export function parseAutopilotId(value: unknown): AutopilotId | null {
  const s = String(value ?? "").trim().toLowerCase();
  if (s === "ardupilot" || s === "px4" || s === "generic") return s;
  return null;
}
