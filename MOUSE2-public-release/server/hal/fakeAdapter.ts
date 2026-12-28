/**
 * In-memory VehicleAdapter that behaves like one simulated vehicle, for tests
 * and offline development. It must pass the same contract tests as the bridge
 * adapter (tests/critical/halContract.test.ts).
 *
 * Mission content is never judged here: validation is delegated to an
 * injected validator, by default the mission bridge's own offline `validate`,
 * so the fake cannot drift from the rules an upload applies. What the fake
 * does model is what the vehicle stores, using the capability table: the
 * ArduPilot home placeholder at seq 0 and DO_JUMP target numbering.
 */
import { readFileSync } from "fs";
import { validateConnectionArgs, ConnectionStringError } from "../mavlinkConnection";
import {
  capabilitiesFor,
  jumpTargetToSeq,
  seqToJumpTarget,
  type AutopilotId,
} from "./capabilities";
import { firmwareInfoFromIdentity } from "./bridgeAdapter";
import type {
  AirframeDetection,
  CalibrationMode,
  CalibrationResult,
  InspectOptions,
  InspectorResult,
  ScriptUploadResult,
  CommandResult,
  FenceDownloadResult,
  FenceUpload,
  FenceUploadResult,
  FirmwareInfo,
  HalResult,
  LogDownloadResult,
  LogListResult,
  MissionDownloadResult,
  MissionUploadResult,
  MissionValidation,
  MissionWaypoint,
  ParamList,
  ParamValue,
  RallyDownloadResult,
  RallyPoint,
  RallyUploadResult,
  VehicleAction,
  VehicleAdapter,
  VehicleIdentity,
} from "./types";

export type MissionValidator = (waypoints: MissionWaypoint[], autopilot: AutopilotId) => Promise<HalResult<MissionValidation>>;

export interface FakeVehicleOptions {
  autopilot?: AutopilotId;
  /** MAV_AUTOPILOT value reported by identify(); defaults to the autopilot's first. */
  mavAutopilot?: number;
  mavType?: number;
  armed?: boolean;
  /** The one connection string the simulated vehicle answers on; any other is a link with no vehicle. */
  connection?: string;
  /** false: every vehicle call fails as if no heartbeat arrived (link lost). */
  reachable?: boolean;
  params?: Record<string, number>;
  /**
   * What the vehicle answers to a request for AUTOPILOT_VERSION. Absent or
   * null: it does not answer (versionStatus "not-answered"), as some
   * autopilots and older firmware do.
   */
  autopilotVersion?: { version: string; versionType?: string; capabilities?: number; customVersion?: string } | null;
  validator: MissionValidator;
}

/** The parameters mavlink_airframe.py detect reads. */
const AIRFRAME_DETECTION_PARAMS = [
  "FRAME_CLASS", "FRAME_TYPE", "MOT_PWM_MIN", "MOT_PWM_MAX", "MOT_PWM_TYPE", "MOT_SPIN_MAX", "SCR_ENABLE",
  ...Array.from({ length: 32 }, (_, i) => `SERVO${i + 1}_FUNCTION`),
];
const SCRIPT_NAME_RE = /^[A-Za-z0-9_-]{1,48}\.lua$/;
const MAX_SCRIPT_BYTES = 64 * 1024;

/** One stored mission item, by seq, as the vehicle holds it. */
interface StoredItem {
  home: boolean;
  waypoint: MissionWaypoint;
}

const POSITIONED = new Set(["flythrough", "waypoint", "spline_waypoint", "land", "takeoff", "hover", "alert", "notify", "patrol", "loiter_turns"]);

function fail(error: string): HalResult<never> {
  return { ok: false, reason: "rejected", error, data: { success: false, error } };
}

export class FakeVehicleAdapter implements VehicleAdapter {
  readonly kind = "fake";
  autopilot: AutopilotId;
  armed: boolean;
  reachable: boolean;
  readonly connection: string;
  readonly params: Map<string, number>;
  /** Every call, for assertions: [method, connection]. */
  readonly calls: Array<[string, string]> = [];
  private mission: StoredItem[] = [];
  private fence: { points: { lat: number; lng: number }[] } | null = null;
  private rally: RallyPoint[] = [];
  private readonly mavAutopilot: number | undefined;
  private readonly mavType: number;
  private readonly validator: MissionValidator;
  autopilotVersion: FakeVehicleOptions["autopilotVersion"];
  /** Calibrations started, in order. */
  readonly calibrations: CalibrationMode[] = [];
  /** Scripts on the vehicle's storage, by remote path. */
  readonly scripts = new Map<string, string>();
  /** Reboots the vehicle accepted (reboot commands and the ESC calibration). */
  reboots = 0;
  /** Calibration cancels received. */
  cancels = 0;
  private readonly refusals = new Map<string, string>();

  constructor(opts: FakeVehicleOptions) {
    this.autopilot = opts.autopilot ?? "ardupilot";
    this.armed = opts.armed ?? false;
    this.reachable = opts.reachable ?? true;
    this.connection = opts.connection ?? "tcp:127.0.0.1:5760";
    this.params = new Map(Object.entries(opts.params ?? {}));
    this.mavAutopilot = opts.mavAutopilot;
    this.mavType = opts.mavType ?? 2;
    this.validator = opts.validator;
    this.autopilotVersion = opts.autopilotVersion ?? null;
  }

  /** The next call of `method` on a reachable link is refused with `error`, as a vehicle that says no. For route tests. */
  refuseNext(method: string, error: string): void {
    this.refusals.set(method, error);
  }

  private get caps() {
    return capabilitiesFor(this.autopilot);
  }

  /** Same refusal as safeSpawn for a bad connection string, then the reachability check. */
  private link(method: string, connection: string): HalResult<never> | null {
    this.calls.push([method, connection]);
    try {
      validateConnectionArgs(["x", "--connection", connection]);
    } catch (e) {
      if (e instanceof ConnectionStringError) return fail(`Invalid connection: ${e.message}`);
      throw e;
    }
    if (!this.reachable || connection !== this.connection) return fail("No heartbeat from the vehicle (fake adapter: nothing on this link)");
    const refusal = this.refusals.get(method);
    if (refusal !== undefined) {
      this.refusals.delete(method);
      return fail(refusal);
    }
    return null;
  }

  // Missions -----------------------------------------------------------------

  async validateMission(waypoints: MissionWaypoint[], autopilot: AutopilotId) {
    this.calls.push(["validateMission", ""]);
    return this.validator(waypoints, autopilot);
  }

  async uploadMission(connection: string, waypoints: MissionWaypoint[]): Promise<HalResult<MissionUploadResult>> {
    const refused = this.link("uploadMission", connection);
    if (refused) return refused;
    // The bridge validates with the rules of the autopilot it hears.
    const v = await this.validator(waypoints, this.autopilot);
    if (!v.ok) return v;
    if (!v.data.valid) return fail(v.data.error);
    const caps = this.caps;
    const items: StoredItem[] = [];
    if (caps.missionSeq0IsHome) {
      const first = waypoints.find((w) => POSITIONED.has(String(w.action || "flythrough").toLowerCase()));
      items.push({ home: true, waypoint: { lat: Number(first?.lat ?? 0), lng: Number(first?.lng ?? 0), altitude: 0 } });
    }
    for (const wp of waypoints) {
      const stored = structuredClone(wp);
      const action = String(wp.action || "flythrough").toLowerCase();
      if (action === "do_jump") {
        const params = { ...((wp.actionParams as Record<string, unknown>) ?? {}) };
        params.targetSeq = jumpTargetToSeq(caps, Number(params.targetSeq ?? 1));
        stored.actionParams = params;
      }
      items.push({ home: false, waypoint: stored });
    }
    this.mission = items;
    return { ok: true, data: { success: true, uploadedItems: items.length, ack: "MAV_MISSION_ACCEPTED" } };
  }

  async downloadMission(connection: string): Promise<HalResult<MissionDownloadResult>> {
    const refused = this.link("downloadMission", connection);
    if (refused) return refused;
    const caps = this.caps;
    let home: MissionDownloadResult["home"] = null;
    const waypoints: MissionWaypoint[] = [];
    this.mission.forEach((item, seq) => {
      if (caps.missionSeq0IsHome && seq === 0) {
        home = { lat: Number(item.waypoint.lat), lng: Number(item.waypoint.lng), altitude: Number(item.waypoint.altitude) };
        return;
      }
      const wp = structuredClone(item.waypoint);
      const action = String(wp.action || "flythrough").toLowerCase();
      const params = { ...((wp.actionParams as Record<string, unknown>) ?? {}) };
      if (action === "do_jump") params.targetSeq = seqToJumpTarget(caps, Number(params.targetSeq));
      waypoints.push({ ...wp, order: waypoints.length + 1, action, actionParams: params });
    });
    return { ok: true, data: { success: true, count: waypoints.length, waypoints, home } };
  }

  // Fence / rally --------------------------------------------------------------

  async uploadFence(connection: string, fence: FenceUpload): Promise<HalResult<FenceUploadResult>> {
    const refused = this.link("uploadFence", connection);
    if (refused) return refused;
    if (!this.caps.legacyFenceRally) return fail(`Geofence: not supported on ${this.caps.label} by this bridge (fake adapter)`);
    if (this.armed) return fail("Vehicle is armed; disarm before uploading a fence");
    if (!Array.isArray(fence.points) || fence.points.length < 3) return fail("fence needs at least 3 points");
    this.fence = { points: fence.points.map((p) => ({ lat: p.lat, lng: p.lng })) };
    return { ok: true, data: { success: true, uploadedPoints: fence.points.length } };
  }

  async downloadFence(connection: string): Promise<HalResult<FenceDownloadResult>> {
    const refused = this.link("downloadFence", connection);
    if (refused) return refused;
    if (!this.caps.legacyFenceRally) return fail(`Geofence: not supported on ${this.caps.label} by this bridge (fake adapter)`);
    const points = this.fence?.points ?? [];
    return { ok: true, data: { success: true, count: points.length, points: points.map((p) => ({ ...p })) } };
  }

  async uploadRally(connection: string, points: RallyPoint[]): Promise<HalResult<RallyUploadResult>> {
    const refused = this.link("uploadRally", connection);
    if (refused) return refused;
    if (!this.caps.legacyFenceRally) return fail(`Rally points: not supported on ${this.caps.label} by this bridge (fake adapter)`);
    this.rally = points.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng), altitude: Number(p.altitude ?? p.alt) }));
    return { ok: true, data: { success: true, uploadedRallyPoints: points.length } };
  }

  async downloadRally(connection: string): Promise<HalResult<RallyDownloadResult>> {
    const refused = this.link("downloadRally", connection);
    if (refused) return refused;
    if (!this.caps.legacyFenceRally) return fail(`Rally points: not supported on ${this.caps.label} by this bridge (fake adapter)`);
    return { ok: true, data: { success: true, count: this.rally.length, points: this.rally.map((p) => ({ ...p })) } };
  }

  // Logs -------------------------------------------------------------------------

  async listLogs(connection: string): Promise<HalResult<LogListResult>> {
    const refused = this.link("listLogs", connection);
    if (refused) return refused;
    return { ok: true, data: { success: true, count: 0, logs: [] } };
  }

  async downloadLog(connection: string, logId: number): Promise<HalResult<LogDownloadResult>> {
    const refused = this.link("downloadLog", connection);
    if (refused) return refused;
    return fail(`Log ${logId} not found`);
  }

  // Identity / state / params --------------------------------------------------

  async identify(connection: string): Promise<HalResult<VehicleIdentity>> {
    const refused = this.link("identify", connection);
    if (refused) return refused;
    const caps = this.caps;
    return {
      ok: true,
      data: {
        autopilot: this.autopilot,
        mavAutopilot: this.mavAutopilot ?? caps.mavAutopilot[0] ?? null,
        mavType: this.mavType,
        armed: this.armed,
        capabilities: caps,
      },
    };
  }

  async getArmedState(connection: string): Promise<HalResult<{ armed: boolean | null }>> {
    const id = await this.identify(connection);
    return id.ok ? { ok: true, data: { armed: id.data.armed } } : id;
  }

  async getFirmwareInfo(connection: string): Promise<HalResult<FirmwareInfo>> {
    const id = await this.identify(connection);
    if (!id.ok) return id;
    const v = this.autopilotVersion;
    // Same shape as mavlink_inspector.py --firmware, read by the same function as the bridge adapter's.
    const answer = v
      ? { version: v.version, versionType: v.versionType ?? "official", capabilities: v.capabilities ?? null, customVersion: v.customVersion ?? null, request: "request_message" }
      : null;
    return { ok: true, data: firmwareInfoFromIdentity(id.data, answer, answer ? "ok" : "not-answered") };
  }

  async listParams(connection: string): Promise<HalResult<ParamList>> {
    const refused = this.link("listParams", connection);
    if (refused) return refused;
    // mavlink_params.py list: sorted [{name, value}].
    const params = Array.from(this.params.keys()).sort().map((name) => ({ name, value: this.params.get(name)! }));
    return { ok: true, data: { success: true, count: params.length, expectedCount: params.length, params } };
  }

  async getParam(connection: string, name: string): Promise<HalResult<ParamValue>> {
    const refused = this.link("getParam", connection);
    if (refused) return refused;
    const key = name.toUpperCase();
    if (!this.params.has(key)) return fail(`Parameter not found or timed out: ${key}`);
    return { ok: true, data: { success: true, name: key, value: this.params.get(key)! } };
  }

  async setParam(connection: string, name: string, value: number): Promise<HalResult<ParamValue>> {
    const refused = this.link("setParam", connection);
    if (refused) return refused;
    const key = name.toUpperCase();
    if (!this.params.has(key)) return fail(`Timed out waiting for ack on ${key}`);
    this.params.set(key, value);
    return { ok: true, data: { success: true, name: key, value } };
  }

  // Commands ---------------------------------------------------------------------

  async sendCommand(connection: string, command: VehicleAction): Promise<HalResult<CommandResult>> {
    const refused = this.link("sendCommand", connection);
    if (refused) return refused;
    switch (command.action) {
      case "require_disarmed":
        return this.armed
          ? fail("Vehicle is armed: disarm it first")
          : { ok: true, data: { success: true, armed: false, ack: 0, ackName: "DISARMED" } };
      case "arm":
        this.armed = true;
        return { ok: true, data: { success: true, ack: 0, ackName: "MAV_RESULT_ACCEPTED" } };
      case "disarm":
        this.armed = false;
        return { ok: true, data: { success: true, ack: 0, ackName: "MAV_RESULT_ACCEPTED" } };
      case "reboot":
        if (this.armed) return fail("Vehicle is armed: refusing to reboot");
        this.reboots += 1;
        return { ok: true, data: { success: true, action: "reboot", ack: 0, ackName: "MAV_RESULT_ACCEPTED" } };
      default:
        return { ok: true, data: { success: true, action: command.action, mode: "mode" in command ? command.mode ?? null : null, ack: 0, ackName: "MAV_RESULT_ACCEPTED" } };
    }
  }

  // Setup: calibration, airframe, inspector ----------------------------------------

  async startCalibration(connection: string, mode: CalibrationMode): Promise<HalResult<CalibrationResult>> {
    const refused = this.link("startCalibration", connection);
    if (refused) return refused;
    // Like the bridge, no armed check here: the routes require a disarmed vehicle first.
    this.calibrations.push(mode);
    if (mode === "esc") {
      this.params.set("ESC_CALIBRATION", 3);
      this.reboots += 1;
      return { ok: true, data: { success: true, mode, ack: 0, message: "ESC calibration mode set; reboot command sent" } };
    }
    return { ok: true, data: { success: true, mode, ack: 0 } };
  }

  async cancelCalibration(connection: string): Promise<HalResult<CalibrationResult>> {
    const refused = this.link("cancelCalibration", connection);
    if (refused) return refused;
    // The bridge sends MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN with param1 0 ("do nothing" for the autopilot).
    this.cancels += 1;
    return { ok: true, data: { success: true, ack: 0 } };
  }

  async detectAirframe(connection: string): Promise<HalResult<AirframeDetection>> {
    const refused = this.link("detectAirframe", connection);
    if (refused) return refused;
    const params: Record<string, number> = {};
    for (const name of AIRFRAME_DETECTION_PARAMS) if (this.params.has(name)) params[name] = this.params.get(name)!;
    if (!("FRAME_CLASS" in params)) {
      return { ok: false, reason: "rejected", error: "FRAME_CLASS could not be read (not an ArduPilot multirotor, or the link drops PARAM_VALUE)", data: { success: false, params } };
    }
    return {
      ok: true,
      data: {
        success: true,
        params,
        missing: AIRFRAME_DETECTION_PARAMS.filter((n) => !(n in params)),
        mavType: this.mavType,
        autopilot: this.mavAutopilot ?? this.caps.mavAutopilot[0] ?? 0,
        armed: this.armed,
      },
    };
  }

  async uploadScript(connection: string, localFile: string, remoteName: string): Promise<HalResult<ScriptUploadResult>> {
    const refused = this.link("uploadScript", connection);
    if (refused) return refused;
    let data: Buffer;
    try {
      data = readFileSync(localFile);
    } catch (e: any) {
      return fail(String(e?.message || e));
    }
    if (!SCRIPT_NAME_RE.test(remoteName)) return fail("script name must be letters, digits, _ or - and end in .lua");
    if (!data.length || data.length > MAX_SCRIPT_BYTES) return fail(`script must be 1-${MAX_SCRIPT_BYTES} bytes`);
    if (this.armed) return fail("vehicle is armed: scripts are only uploaded disarmed");
    const remotePath = `/APM/scripts/${remoteName}`;
    this.scripts.set(remotePath, data.toString("utf8"));
    return { ok: true, data: { success: true, remotePath, bytes: data.length, verified: true } };
  }

  async inspect(connection: string, opts?: InspectOptions): Promise<HalResult<InspectorResult>> {
    const refused = this.link("inspect", connection);
    if (refused) return refused;
    if (opts?.liveDurationS !== undefined) {
      const d = Number(opts.liveDurationS) || 2;
      return {
        ok: true,
        data: { success: true, live: { durationSec: d, messageCounts: { HEARTBEAT: Math.round(d) }, messageRates: { HEARTBEAT: 1 }, bins: [], latest: { attitude: null, gps: null, sysStatus: null } } },
      };
    }
    const heartbeat = {
      type: this.mavType,
      autopilot: this.mavAutopilot ?? this.caps.mavAutopilot[0] ?? 0,
      baseMode: this.armed ? 128 + 81 : 81,
      customMode: 0,
      systemStatus: this.armed ? 4 : 3,
    };
    return { ok: true, data: { success: true, snapshot: { heartbeat, attitude: null, gps: null, sysStatus: null, receivedTypes: ["HEARTBEAT"] } } };
  }
}
