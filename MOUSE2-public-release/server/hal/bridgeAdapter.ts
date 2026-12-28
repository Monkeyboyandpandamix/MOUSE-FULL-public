/**
 * VehicleAdapter over the existing pymavlink bridges in scripts/.
 *
 * Every call runs the same script, sub-command, arguments and stdin payload
 * the routes used to build themselves, through safeSpawn (connection-string
 * validation, kill deadlines, spawn-error handling). Output is read the same
 * way: the trimmed stdout parsed as JSON, an empty stdout read as `{}`.
 */
import path from "path";
import { safeSpawn } from "../bridge";
import {
  capabilitiesFor,
  autopilotFromHeartbeat,
  protocolCapabilityFlags,
  type AutopilotId,
} from "./capabilities";
import type {
  AirframeDetection,
  CalibrationMode,
  CalibrationResult,
  FirmwareVersionStatus,
  InspectOptions,
  InspectorResult,
  ScriptUploadResult,
  CallOptions,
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

/** Default timeouts (s), as the routes passed them before the HAL. */
export const DEFAULT_TIMEOUTS_S = {
  missionUpload: 14,
  missionDownload: 14,
  fenceUpload: 12,
  fenceDownload: 10,
  rallyUpload: 12,
  rallyDownload: 12,
  logList: 10,
  logDownload: 12,
  identify: 6,
  paramList: 12,
  paramGet: 8,
  paramSet: 8,
  command: 10,
  firmware: 6,
  calibrationStart: 10,
  calibrationCancel: 8,
  airframeDetect: 8,
  scriptUpload: 8,
  inspectorLiveDuration: 2,
} as const;

/** How a bridge's stdout is read: all of it as one JSON document, or only its last line that starts with "{". */
type OutputFormat = "json" | "last-json-line";

export interface BridgeRun {
  /** Parsed stdout, or undefined when it was not JSON. */
  parsed: unknown;
  stderr: string;
}

/**
 * Runs vehicle_control.py with the given argv (after the script path). The
 * server passes its own runner, which first stops one-shot manual control on
 * the same link (RI-S5b); the default spawns the script directly.
 */
export type VehicleControlRunner = (args: string[]) => Promise<{ ok: boolean; data?: any; error?: string | null }>;

export interface BridgeAdapterOptions {
  pythonExec: string;
  scriptsDir: string;
  runVehicleControl?: VehicleControlRunner;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Turns one bridge run into a HalResult, `accept` deciding success from the parsed output. */
export function toResult<T>(run: BridgeRun, accept: (p: Record<string, unknown>) => boolean = (p) => p.success === true): HalResult<T> {
  if (run.parsed === undefined) {
    return { ok: false, reason: "invalid-response", error: run.stderr || null };
  }
  const p = isRecord(run.parsed) ? run.parsed : {};
  if (accept(p)) return { ok: true, data: p as T };
  const bridgeError = typeof p.error === "string" && p.error ? p.error : null;
  return { ok: false, reason: "rejected", error: bridgeError || run.stderr || null, data: p };
}

export class BridgeVehicleAdapter implements VehicleAdapter {
  readonly kind = "pymavlink-bridge";
  private readonly opts: BridgeAdapterOptions;

  constructor(opts: BridgeAdapterOptions) {
    this.opts = opts;
  }

  private script(name: string): string {
    return path.join(this.opts.scriptsDir, name);
  }

  /**
   * Spawns one bridge and collects its output. Rejects only when the process
   * cannot be created at all. "last-json-line" (mavlink_airframe.py, whose
   * MAVFTP code may print before the result) reads the last stdout line that
   * starts with "{" and trims stderr, as that route's runner did.
   */
  run(script: string, args: string[], stdin?: unknown, format: OutputFormat = "json"): Promise<BridgeRun> {
    return new Promise<BridgeRun>((resolve, reject) => {
      let py;
      try {
        py = safeSpawn(this.opts.pythonExec, [this.script(script), ...args]);
      } catch (e) {
        reject(e);
        return;
      }
      let out = "";
      let err = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr.on("data", (d: Buffer) => (err += d.toString()));
      if (stdin !== undefined) {
        py.stdin.write(JSON.stringify(stdin));
        py.stdin.end();
      }
      py.on("close", () => {
        let parsed: unknown;
        const text =
          format === "last-json-line"
            ? out.trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "{}"
            : (out || "").trim() || "{}";
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        resolve({ parsed, stderr: format === "last-json-line" ? err.trim() : err });
      });
    });
  }

  private t(opts: CallOptions | undefined, fallback: number): string {
    const v = Number(opts?.timeoutS);
    return String(Number.isFinite(v) && v > 0 ? v : fallback);
  }

  // Missions -----------------------------------------------------------------

  async uploadMission(connection: string, waypoints: MissionWaypoint[], opts?: CallOptions) {
    const run = await this.run(
      "mavlink_mission.py",
      ["upload", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.missionUpload)],
      { waypoints },
    );
    return toResult<MissionUploadResult>(run);
  }

  async downloadMission(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_mission.py", [
      "download", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.missionDownload),
    ]);
    return toResult<MissionDownloadResult>(run);
  }

  async validateMission(waypoints: MissionWaypoint[], autopilot: AutopilotId): Promise<HalResult<MissionValidation>> {
    const run = await this.run("mavlink_mission.py", ["validate"], {
      waypoints,
      autopilot: capabilitiesFor(autopilot).bridgeAutopilot,
    });
    const result = toResult<Record<string, unknown>>(run, (p) => p.valid === true || p.valid === false);
    if (!result.ok) return result;
    const p = result.data;
    if (p.valid === true) {
      return { ok: true, data: { valid: true, count: Number(p.count ?? waypoints.length), items: Number(p.items ?? waypoints.length) } };
    }
    return { ok: true, data: { valid: false, error: String(p.error || "Invalid mission") } };
  }

  // Fence / rally --------------------------------------------------------------

  async uploadFence(connection: string, fence: FenceUpload, opts?: CallOptions) {
    const run = await this.run(
      "mavlink_fence.py",
      ["upload", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.fenceUpload)],
      fence,
    );
    return toResult<FenceUploadResult>(run);
  }

  async downloadFence(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_fence.py", [
      "download", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.fenceDownload),
    ]);
    return toResult<FenceDownloadResult>(run);
  }

  async uploadRally(connection: string, points: RallyPoint[], opts?: CallOptions) {
    const run = await this.run(
      "mavlink_rally.py",
      ["upload", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.rallyUpload)],
      { points },
    );
    return toResult<RallyUploadResult>(run);
  }

  async downloadRally(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_rally.py", [
      "download", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.rallyDownload),
    ]);
    return toResult<RallyDownloadResult>(run);
  }

  // Logs -------------------------------------------------------------------------

  async listLogs(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_dataflash.py", [
      "list", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.logList),
    ]);
    return toResult<LogListResult>(run);
  }

  async downloadLog(connection: string, logId: number, outputPath: string, opts?: CallOptions) {
    const run = await this.run("mavlink_dataflash.py", [
      "download", "--connection", connection, "--log-id", String(logId), "--output", outputPath,
      "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.logDownload),
    ]);
    return toResult<LogDownloadResult>(run);
  }

  // Identity / state / params --------------------------------------------------

  async identify(connection: string, opts?: CallOptions): Promise<HalResult<VehicleIdentity>> {
    const run = await this.run("mavlink_inspector.py", [
      "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.identify),
    ]);
    // mavlink_inspector.py prints {"success": true, "snapshot": {"heartbeat": {...}, ...}}.
    const heartbeatOf = (p: Record<string, unknown>) => (isRecord(p.snapshot) && isRecord(p.snapshot.heartbeat) ? p.snapshot.heartbeat : null);
    const result = toResult<Record<string, unknown>>(run, (p) => p.success === true && heartbeatOf(p) !== null);
    if (!result.ok) {
      // A snapshot without a heartbeat is not an identity: say so rather than report a blank error.
      return result.reason === "rejected" && !result.error ? { ...result, error: "Inspector reported no heartbeat" } : result;
    }
    return { ok: true, data: identityFromHeartbeat(heartbeatOf(result.data)!) };
  }

  async getArmedState(connection: string, opts?: CallOptions): Promise<HalResult<{ armed: boolean | null }>> {
    const id = await this.identify(connection, opts);
    return id.ok ? { ok: true, data: { armed: id.data.armed } } : id;
  }

  /**
   * The heartbeat, then AUTOPILOT_VERSION (mavlink_inspector.py --firmware).
   * A vehicle that does not answer the version request still gives the
   * heartbeat's part, with versionStatus saying why the version is missing.
   */
  async getFirmwareInfo(connection: string, opts?: CallOptions): Promise<HalResult<FirmwareInfo>> {
    const run = await this.run("mavlink_inspector.py", [
      "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.firmware), "--firmware",
    ]);
    const heartbeatOf = (p: Record<string, unknown>) => (isRecord(p.snapshot) && isRecord(p.snapshot.heartbeat) ? p.snapshot.heartbeat : null);
    const result = toResult<Record<string, unknown>>(run, (p) => p.success === true && heartbeatOf(p) !== null);
    if (!result.ok) {
      return result.reason === "rejected" && !result.error ? { ...result, error: "Inspector reported no heartbeat" } : result;
    }
    const identity = identityFromHeartbeat(heartbeatOf(result.data)!);
    return { ok: true, data: firmwareInfoFromIdentity(identity, result.data.autopilotVersion, result.data.autopilotVersionStatus) };
  }

  async listParams(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_params.py", [
      "list", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.paramList),
    ]);
    return toResult<ParamList>(run);
  }

  async getParam(connection: string, name: string, opts?: CallOptions) {
    const run = await this.run("mavlink_params.py", [
      "get", "--connection", connection, "--name", name, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.paramGet),
    ]);
    return toResult<ParamValue>(run);
  }

  async setParam(connection: string, name: string, value: number, opts?: CallOptions) {
    const run = await this.run("mavlink_params.py", [
      "set", "--connection", connection, "--name", name, "--value", String(value),
      "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.paramSet),
    ]);
    return toResult<ParamValue>(run);
  }

  // Commands ---------------------------------------------------------------------

  async sendCommand(connection: string, command: VehicleAction, opts?: CallOptions): Promise<HalResult<CommandResult>> {
    const args = vehicleActionArgs(connection, command, this.t(opts, DEFAULT_TIMEOUTS_S.command));
    if (this.opts.runVehicleControl) {
      const r = await this.opts.runVehicleControl(args);
      if (r.data === null || r.data === undefined) {
        return { ok: false, reason: "invalid-response", error: r.error || null };
      }
      return toResult<CommandResult>({ parsed: r.data, stderr: r.error || "" });
    }
    return toResult<CommandResult>(await this.run("mavlink_vehicle_control.py", args));
  }

  // Setup: calibration, airframe, inspector ----------------------------------------

  async startCalibration(connection: string, mode: CalibrationMode, opts?: CallOptions) {
    const run = await this.run("mavlink_calibration.py", [
      "start", "--connection", connection, "--mode", mode, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.calibrationStart),
    ]);
    return toResult<CalibrationResult>(run);
  }

  async cancelCalibration(connection: string, opts?: CallOptions) {
    const run = await this.run("mavlink_calibration.py", [
      "cancel", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.calibrationCancel),
    ]);
    return toResult<CalibrationResult>(run);
  }

  async detectAirframe(connection: string, opts?: CallOptions) {
    const run = await this.run(
      "mavlink_airframe.py",
      ["detect", "--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.airframeDetect)],
      undefined,
      "last-json-line",
    );
    return toResult<AirframeDetection>(run);
  }

  async uploadScript(connection: string, localFile: string, remoteName: string, opts?: CallOptions) {
    const run = await this.run(
      "mavlink_airframe.py",
      ["upload-script", "--connection", connection, "--file", localFile, "--name", remoteName, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.scriptUpload)],
      undefined,
      "last-json-line",
    );
    return toResult<ScriptUploadResult>(run);
  }

  async inspect(connection: string, opts?: InspectOptions) {
    const args = ["--connection", connection, "--timeout", this.t(opts, DEFAULT_TIMEOUTS_S.identify)];
    if (opts?.liveDurationS !== undefined) {
      const d = Number(opts.liveDurationS);
      args.push("--live", "--duration", String(Number.isFinite(d) && d > 0 ? d : DEFAULT_TIMEOUTS_S.inspectorLiveDuration));
    }
    return toResult<InspectorResult>(await this.run("mavlink_inspector.py", args));
  }
}

/** argv for `mavlink_vehicle_control.py action ...`. */
export function vehicleActionArgs(connection: string, command: VehicleAction, timeoutS: string): string[] {
  const args = ["action", "--connection", connection, "--action", command.action];
  if (command.action === "set_mode") args.push("--mode", String(command.mode));
  else if ("mode" in command && command.mode) args.push("--mode", String(command.mode));
  if (command.action === "takeoff") args.push("--altitude", String(command.altitude));
  if (command.action === "gimbal") args.push("--pitch", String(command.pitch), "--yaw", String(command.yaw));
  args.push("--timeout", timeoutS);
  return args;
}

/** MAV_MODE_FLAG_SAFETY_ARMED. */
const SAFETY_ARMED = 128;

export function identityFromHeartbeat(hb: Record<string, unknown>): VehicleIdentity {
  const autopilot = autopilotFromHeartbeat(hb.autopilot);
  const num = (v: unknown) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  const baseMode = num(hb.baseMode);
  return {
    autopilot,
    mavAutopilot: num(hb.autopilot),
    mavType: num(hb.type),
    // Only a flight controller's base_mode says whether the vehicle is armed.
    armed: autopilot && baseMode !== null ? (baseMode & SAFETY_ARMED) !== 0 : null,
    capabilities: autopilot ? capabilitiesFor(autopilot) : null,
  };
}

const VERSION_STATUSES: readonly FirmwareVersionStatus[] = ["ok", "no-autopilot-heartbeat", "not-answered", "no-version", "not-requested"];
const VERSION_REQUESTS = ["request_message", "request_autopilot_capabilities"] as const;

/**
 * FirmwareInfo from a heartbeat identity and, when the vehicle answered, the
 * bridge's `autopilotVersion` object. Every field the answer lacks, or that is
 * malformed, is null; the version is never guessed from the autopilot type.
 */
export function firmwareInfoFromIdentity(id: VehicleIdentity, autopilotVersion?: unknown, status?: unknown): FirmwareInfo {
  const v = isRecord(autopilotVersion) ? autopilotVersion : null;
  const int = (x: unknown) => (x === null || x === undefined || x === "" || !Number.isInteger(Number(x)) || Number(x) < 0 ? null : Number(x));
  const str = (x: unknown, max = 64) => (typeof x === "string" && x.trim() && x.length <= max ? x.trim() : null);
  const version = v && typeof v.version === "string" && /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v.version) ? v.version : null;
  let versionStatus: FirmwareVersionStatus;
  if (!id.autopilot) versionStatus = "no-autopilot-heartbeat";
  else if (version) versionStatus = "ok";
  else if (v) versionStatus = "no-version";
  else versionStatus = VERSION_STATUSES.includes(status as FirmwareVersionStatus) && status !== "ok" ? (status as FirmwareVersionStatus) : "not-requested";
  const capabilities = v ? int(v.capabilities) : null;
  return {
    autopilot: id.autopilot,
    autopilotLabel: id.capabilities?.label ?? null,
    mavType: id.mavType,
    version,
    versionType: version ? str(v!.versionType, 16) : null,
    versionStatus,
    versionRequest: v && VERSION_REQUESTS.includes(v.request as any) ? (v.request as FirmwareInfo["versionRequest"]) : null,
    customVersion: v ? str(v.customVersion, 40) : null,
    boardVersion: v ? int(v.boardVersion) : null,
    vendorId: v ? int(v.vendorId) : null,
    productId: v ? int(v.productId) : null,
    protocolCapabilities: capabilities,
    protocolFlags: capabilities === null ? null : protocolCapabilityFlags(capabilities),
  };
}
