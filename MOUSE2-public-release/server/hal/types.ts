/**
 * Vehicle adapter interface (HAL).
 *
 * Routes talk to a VehicleAdapter instead of spawning pymavlink bridges. The
 * one production implementation (BridgeVehicleAdapter) runs the existing
 * bridges unchanged; FakeVehicleAdapter simulates a vehicle for tests. Both
 * must pass tests/critical/halContract.test.ts.
 *
 * Results never throw for a vehicle-side failure: they come back as
 * `{ ok: false }` with the bridge's own error text, so a route can keep its
 * existing status codes and messages.
 */
import type { AutopilotCapabilities, AutopilotId } from "./capabilities";

export type HalFailureReason =
  /** The bridge/vehicle answered and said no (or the request was refused before reaching it). */
  | "rejected"
  /** No usable answer: the bridge printed something that is not JSON, or nothing at all. */
  | "invalid-response";

export type HalResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      reason: HalFailureReason;
      /** The bridge's error, else its stderr; null when it gave neither (the caller supplies a default). */
      error: string | null;
      /** The parsed bridge output when there was one. */
      data?: Record<string, unknown>;
    };

/** One planner waypoint as the UI sends it; validated only by the bridge. */
export type MissionWaypoint = Record<string, unknown>;

export interface MissionUploadResult extends Record<string, unknown> {
  success: true;
  uploadedItems?: number;
  ack?: string;
}

export interface MissionDownloadResult extends Record<string, unknown> {
  success: true;
  count: number;
  waypoints: MissionWaypoint[];
  /** The autopilot's home (seq 0) when it keeps one there, else null. */
  home: { lat: number; lng: number; altitude: number } | null;
}

export type MissionValidation =
  | { valid: true; count: number; items: number }
  | { valid: false; error: string };

export interface FenceUpload {
  points: { lat: number; lng: number }[];
  action: string;
  minAltitude: number;
  maxAltitude: number;
  enable: boolean;
}

export interface FenceUploadResult extends Record<string, unknown> {
  success: true;
  uploadedPoints: number;
}

export interface FenceDownloadResult extends Record<string, unknown> {
  success: true;
  count: number;
  points: { lat: number; lng: number }[];
}

export interface RallyPoint extends Record<string, unknown> {
  lat: number;
  lng: number;
  altitude?: number;
}

export interface RallyUploadResult extends Record<string, unknown> {
  success: true;
  uploadedRallyPoints: number;
}

export interface RallyDownloadResult extends Record<string, unknown> {
  success: true;
  count: number;
  points: RallyPoint[];
}

export interface LogListResult extends Record<string, unknown> {
  success: true;
}

export interface LogDownloadResult extends Record<string, unknown> {
  success: true;
  output?: string;
  size?: number;
}

/** What one autopilot HEARTBEAT says about the vehicle. */
export interface VehicleIdentity {
  /** null when the heartbeat heard was not from a flight controller. */
  autopilot: AutopilotId | null;
  /** Raw MAV_AUTOPILOT and MAV_TYPE values. */
  mavAutopilot: number | null;
  mavType: number | null;
  /** From base_mode's SAFETY_ARMED flag; null when not known. */
  armed: boolean | null;
  /** null when autopilot is null: never guessed. */
  capabilities: AutopilotCapabilities | null;
}

/**
 * Why `FirmwareInfo.version` is null, when it is:
 * - "no-autopilot-heartbeat": the heartbeat heard was not from a flight controller, so nothing was asked;
 * - "not-answered": neither MAV_CMD_REQUEST_MESSAGE(AUTOPILOT_VERSION) nor MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES got an answer;
 * - "no-version": AUTOPILOT_VERSION came back with flight_sw_version 0;
 * - "not-requested": the adapter cannot ask (it read the heartbeat only).
 */
export type FirmwareVersionStatus = "ok" | "no-autopilot-heartbeat" | "not-answered" | "no-version" | "not-requested";

/**
 * What is known about the firmware. The heartbeat gives the autopilot and
 * MAV_TYPE; the version and the protocol capabilities come from
 * AUTOPILOT_VERSION when the vehicle answers the request for it. Anything the
 * vehicle did not say is null: never assumed.
 */
export interface FirmwareInfo {
  autopilot: AutopilotId | null;
  autopilotLabel: string | null;
  mavType: number | null;
  /** "major.minor.patch" from AUTOPILOT_VERSION.flight_sw_version, or null. */
  version: string | null;
  /** FIRMWARE_VERSION_TYPE of that version: "dev", "alpha", "beta", "rc", "official", or null. */
  versionType: string | null;
  versionStatus: FirmwareVersionStatus;
  /** How AUTOPILOT_VERSION was obtained: MAV_CMD_REQUEST_MESSAGE (512) or MAV_CMD_REQUEST_AUTOPILOT_CAPABILITIES (520). */
  versionRequest: "request_message" | "request_autopilot_capabilities" | null;
  /** flight_custom_version (the firmware's git hash, as text or hex), or null. */
  customVersion: string | null;
  boardVersion: number | null;
  vendorId: number | null;
  productId: number | null;
  /** MAV_PROTOCOL_CAPABILITY bitmask as sent, and its flag names; null when not answered. */
  protocolCapabilities: number | null;
  protocolFlags: string[] | null;
}

export interface ParamValue extends Record<string, unknown> {
  success: true;
  name: string;
  value: number;
  type?: number;
}

export interface ParamList extends Record<string, unknown> {
  success: true;
}

/**
 * Vehicle actions mavlink_vehicle_control.py accepts (`action --action ...`).
 * `mode` may ride along on any action: POST /api/mavlink/vehicle/action and the
 * swarm routes always passed a given mode to the bridge, which echoes it in its
 * result, so the adapter passes it on unchanged.
 */
export type VehicleAction =
  | { action: "arm"; mode?: string }
  | { action: "disarm"; mode?: string }
  | { action: "set_mode"; mode: string }
  | { action: "reboot"; mode?: string }
  | { action: "takeoff"; altitude: number; mode?: string }
  | { action: "gimbal"; pitch: number; yaw: number; mode?: string }
  /** MAV_CMD_MISSION_START; success only once the vehicle reports AUTO (ArduPilot) or Mission (PX4). */
  | { action: "mission_start" }
  | { action: "require_disarmed" };

/** Sensor calibrations mavlink_calibration.py starts (MAV_CMD_PREFLIGHT_CALIBRATION, or the ESC calibration reboot). */
export type CalibrationMode = "compass" | "accel" | "radio" | "esc" | "gyro" | "baro" | "level";
export const CALIBRATION_MODES: readonly CalibrationMode[] = ["compass", "accel", "radio", "esc", "gyro", "baro", "level"];

export interface CalibrationResult extends Record<string, unknown> {
  success: true;
  ack?: number | null;
}

/** mavlink_airframe.py detect: the raw frame/output parameters; interpreting them is shared/airframe.ts. */
export interface AirframeDetection extends Record<string, unknown> {
  success: true;
  params: Record<string, number>;
  missing?: string[];
  mavType?: number;
  autopilot?: number;
  armed?: boolean;
}

export interface ScriptUploadResult extends Record<string, unknown> {
  success: true;
  remotePath: string;
  bytes: number;
  verified?: boolean;
}

/** mavlink_inspector.py output: `snapshot` (one heartbeat plus the first ATTITUDE/GPS/SYS_STATUS) or `live` (message rates). */
export interface InspectorResult extends Record<string, unknown> {
  success: true;
}

export interface CommandResult extends Record<string, unknown> {
  success: true;
  ack?: number | null;
  ackName?: string;
}

/** Per-call timeouts in seconds; each bridge also has its kill deadline in server/bridge.ts. */
export interface CallOptions {
  timeoutS?: number;
}

export interface InspectOptions extends CallOptions {
  /** Count messages for this many seconds instead of taking a snapshot. */
  liveDurationS?: number;
}

export interface VehicleAdapter {
  /** Short name for logs and test titles. */
  readonly kind: string;

  // Missions
  uploadMission(connection: string, waypoints: MissionWaypoint[], opts?: CallOptions): Promise<HalResult<MissionUploadResult>>;
  downloadMission(connection: string, opts?: CallOptions): Promise<HalResult<MissionDownloadResult>>;
  /** Offline: the exact checks an upload applies, for the given autopilot. Needs no vehicle. */
  validateMission(waypoints: MissionWaypoint[], autopilot: AutopilotId): Promise<HalResult<MissionValidation>>;

  // Geofence and rally points
  uploadFence(connection: string, fence: FenceUpload, opts?: CallOptions): Promise<HalResult<FenceUploadResult>>;
  downloadFence(connection: string, opts?: CallOptions): Promise<HalResult<FenceDownloadResult>>;
  uploadRally(connection: string, points: RallyPoint[], opts?: CallOptions): Promise<HalResult<RallyUploadResult>>;
  downloadRally(connection: string, opts?: CallOptions): Promise<HalResult<RallyDownloadResult>>;

  // Onboard logs
  listLogs(connection: string, opts?: CallOptions): Promise<HalResult<LogListResult>>;
  downloadLog(connection: string, logId: number, outputPath: string, opts?: CallOptions): Promise<HalResult<LogDownloadResult>>;

  // Identity, state, parameters
  identify(connection: string, opts?: CallOptions): Promise<HalResult<VehicleIdentity>>;
  getArmedState(connection: string, opts?: CallOptions): Promise<HalResult<{ armed: boolean | null }>>;
  getFirmwareInfo(connection: string, opts?: CallOptions): Promise<HalResult<FirmwareInfo>>;
  listParams(connection: string, opts?: CallOptions): Promise<HalResult<ParamList>>;
  getParam(connection: string, name: string, opts?: CallOptions): Promise<HalResult<ParamValue>>;
  setParam(connection: string, name: string, value: number, opts?: CallOptions): Promise<HalResult<ParamValue>>;

  // Commands
  sendCommand(connection: string, command: VehicleAction, opts?: CallOptions): Promise<HalResult<CommandResult>>;

  // Setup: calibration, airframe, link inspection
  /** Starts a calibration. Does not check the armed state: callers require a disarmed vehicle first. */
  startCalibration(connection: string, mode: CalibrationMode, opts?: CallOptions): Promise<HalResult<CalibrationResult>>;
  /** "Cancel/reset" as the bridge implements it: MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN with param1 0 ("do nothing" for the autopilot). */
  cancelCalibration(connection: string, opts?: CallOptions): Promise<HalResult<CalibrationResult>>;
  detectAirframe(connection: string, opts?: CallOptions): Promise<HalResult<AirframeDetection>>;
  /** Puts a local script file on the vehicle (MAVFTP) and reads it back. The bridge refuses an armed vehicle. */
  uploadScript(connection: string, localFile: string, remoteName: string, opts?: CallOptions): Promise<HalResult<ScriptUploadResult>>;
  /** The link inspector's snapshot, or with liveDurationS its message rates. */
  inspect(connection: string, opts?: InspectOptions): Promise<HalResult<InspectorResult>>;
}
