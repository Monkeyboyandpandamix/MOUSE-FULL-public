// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import path from "path";
import os from "os";
import { mkdtemp, rm, writeFile } from "fs/promises";
import {
  AIRFRAME_PROFILES,
  ESC_PROTOCOLS,
  detectAirframe,
  generateMotorMatrixLua,
  validateGeometry,
  type AirframeProfile,
  type MotorGeometry,
} from "@shared/airframe";
import { PARAM_NAME_RE } from "@shared/terminalCommands";
import {
appendCloudDocument,logCloudErr
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import {
  calibrationState,
  OPTIONAL_HARDWARE_PROFILES,
  scheduleRuntimeStatePersist,
} from "./shared";
import type { RouteDeps } from "./deps";
import {
  asLegacyResult,
  capabilitiesFor,
  getVehicleAdapter,
  profileFromIdentity,
  type CalibrationMode,
  type HalResult,
} from "../hal";
import { getParamVia, requireDisarmedVia, setParamVia, vehicleCommandVia } from "../hal/vehicleCalls";
import { isArmedTunableParam } from "@shared/armedTunableParams";

/**
 * The error text a route reported for a failed bridge run: the bridge's error,
 * else its stderr, else `rejected` when it printed JSON without one, or
 * `invalid` when it printed no JSON at all (the routes' old catch branch).
 */
function failureText(r: Extract<HalResult<unknown>, { ok: false }>, rejected: string, invalid: string): string {
  return r.error || (r.reason === "invalid-response" ? invalid : rejected);
}

// MAVLink parameter ids: up to 16 characters, upper-case letters, digits and "_"
// (the same rule as the terminal's param set / param show).
const PARAM_NAME = PARAM_NAME_RE;
// The parameters the Flight Mode Mapping panel reads and may write.
const MODE_MAPPING_PARAMS = [
  "FLTMODE1", "FLTMODE2", "FLTMODE3", "FLTMODE4", "FLTMODE5", "FLTMODE6",
  "MODE_CH", "RCMAP_ROLL", "RCMAP_PITCH", "RCMAP_THROTTLE", "RCMAP_YAW",
];
/**
 * A parameter value from a request: a finite number, or a string holding one.
 * Number(null), Number(""), Number(false) and Number([]) are all 0, so a
 * missing or empty value used to write 0 to the vehicle.
 */
function paramValue(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw);
  return NaN;
}
// More than any autopilot has (ArduPilot ~1,300); each one is a bridge run on the link.
const MAX_IMPORT_PARAMS = 5000;

export function registerMavlinkConfigRoutes(app: Express, deps: RouteDeps): void {
  /**
   * Configuration workflows (airframe, mode mapping, optional hardware,
   * calibration) change parameters that act on a flying vehicle (MOT_*, RCMAP_*,
   * FLTMODE*) or start procedures (ESC calibration) that must never run armed.
   * They go ahead only on an autopilot heartbeat that says "disarmed";
   * otherwise 409 and nothing is written.
   */
  const requireDisarmed = async (connectionString: string, res: any): Promise<boolean> => {
    const disarmed = await requireDisarmedVia(connectionString, 4);
    if (disarmed.ok) return true;
    res.status(409).json({ success: false, error: disarmed.error || "Could not confirm the vehicle is disarmed" });
    return false;
  };

  // MAVLink Parameter Manager API (ArduPilot/Cube+)
  app.get("/api/mavlink/params", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }

      const timeout = Math.max(3, Math.min(30, Number(req.query.timeout || 12)));
      const r = await getVehicleAdapter({ connectionString }).listParams(connectionString, { timeoutS: timeout });
      if (r.ok) return res.json(r.data);
      return res.status(500).json({ success: false, error: failureText(r, "Parameter list failed", "Invalid response from MAVLink bridge") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to fetch params" });
    }
  });

  app.get("/api/mavlink/params/:name", async (req, res, next) => {
    // Registered before GET /params/export, which it used to swallow (a read of
    // a parameter called "EXPORT"), so the panel's export never worked.
    if (String(req.params.name || "").toLowerCase() === "export") return next();
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }
      const name = String(req.params.name || "").trim().toUpperCase();
      if (!PARAM_NAME.test(name)) {
        return res.status(400).json({ success: false, error: "parameter name must be 1-16 characters A-Z, 0-9 or _" });
      }

      const timeout = Math.max(3, Math.min(20, Number(req.query.timeout || 8)));
      const r = await getVehicleAdapter({ connectionString }).getParam(connectionString, name, { timeoutS: timeout });
      if (r.ok) return res.json(r.data);
      return res
        .status(r.reason === "invalid-response" ? 500 : 404)
        .json({ success: false, error: failureText(r, "Parameter not found", "Invalid response from MAVLink bridge") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to fetch parameter" });
    }
  });

  app.patch("/api/mavlink/params/:name", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || req.query.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }

      const name = String(req.params.name || "").trim().toUpperCase();
      const value = paramValue(req.body?.value);
      if (!PARAM_NAME.test(name) || !Number.isFinite(value)) {
        return res.status(400).json({ success: false, error: "valid parameter name (1-16 characters A-Z, 0-9, _) and numeric value required" });
      }

      // PARAM-ARMED: tuning parameters may change in flight; anything else needs a disarmed vehicle.
      if (!isArmedTunableParam(name)) {
        const disarmed = await requireDisarmedVia(connectionString, 4);
        if (!disarmed.ok) {
          return res.status(409).json({
            success: false,
            error: `${name} can only be changed while the vehicle is disarmed (${disarmed.error || "could not confirm it is disarmed"}). In flight, only tuning parameters (gains, filters, navigation speeds) can be changed.`,
          });
        }
      }

      const timeout = Math.max(3, Math.min(20, Number(req.body?.timeout || req.query.timeout || 8)));
      const r = await getVehicleAdapter({ connectionString }).setParam(connectionString, name, value, { timeoutS: timeout });
      if (r.ok) return res.json(r.data);
      return res.status(500).json({ success: false, error: failureText(r, "Failed to set parameter", "Invalid response from MAVLink bridge") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to set parameter" });
    }
  });

  app.post("/api/mavlink/params/import", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const params = Array.isArray(req.body?.params) ? req.body.params : [];
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }
      if (!params.length) {
        return res.status(400).json({ success: false, error: "params array is required" });
      }
      if (params.length > MAX_IMPORT_PARAMS) {
        return res.status(400).json({ success: false, error: `at most ${MAX_IMPORT_PARAMS} parameters per import` });
      }

      // PARAM-ARMED: a file with anything but tuning parameters is applied only to a
      // disarmed vehicle, and then whole; it is not applied in part while armed.
      const notTunable = params
        .map((p: any) => String(p?.name || "").trim().toUpperCase())
        .filter((n: string) => PARAM_NAME.test(n) && !isArmedTunableParam(n));
      if (notTunable.length) {
        const disarmed = await requireDisarmedVia(connectionString, 4);
        if (!disarmed.ok) {
          return res.status(409).json({
            success: false,
            error: `This file changes parameters that can only be changed while the vehicle is disarmed (${disarmed.error || "could not confirm it is disarmed"}). Nothing was written.`,
            needsDisarmed: notTunable.slice(0, 50),
          });
        }
      }

      const applied: any[] = [];
      const failed: any[] = [];
      for (const p of params) {
        const name = String(p?.name || "").trim().toUpperCase();
        const value = paramValue(p?.value);
        if (!PARAM_NAME.test(name) || !Number.isFinite(value)) {
          failed.push({ name, value, error: "invalid input" });
          continue;
        }

        const r = await getVehicleAdapter({ connectionString }).setParam(connectionString, name, value, { timeoutS: 6 });
        if (r.ok) applied.push({ name, value: r.data.value });
        else failed.push({ name, value, error: failureText(r, "set failed", "invalid bridge response") });
      }

      res.json({ success: true, applied, failed });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to import parameters" });
    }
  });

  app.get("/api/mavlink/params/export", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }

      const r = await getVehicleAdapter({ connectionString }).listParams(connectionString, { timeoutS: 14 });
      if (!r.ok) {
        return res.status(500).json({ success: false, error: failureText(r, "Export failed", "Invalid response from MAVLink bridge") });
      }
      const parsed: any = r.data;
      const payload = {
        exportedAt: new Date().toISOString(),
        connectionString,
        count: parsed.count || 0,
        params: parsed.params || [],
      };
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Content-Disposition", `attachment; filename=fc-params-${Date.now()}.json`);
      return res.send(JSON.stringify(payload, null, 2));
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to export parameters" });
    }
  });

  app.post("/api/mavlink/params/compare", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const inputRaw = req.body?.params;
      const inputList = Array.isArray(inputRaw)
        ? inputRaw
        : inputRaw && typeof inputRaw === "object"
          ? Object.entries(inputRaw).map(([name, value]) => ({ name, value }))
          : [];
      if (!inputList.length) return res.status(400).json({ success: false, error: "params array/object is required" });
      const tolerance = Math.max(0, Number(req.body?.tolerance ?? 0.001));

      const r = await getVehicleAdapter({ connectionString }).listParams(connectionString, { timeoutS: 12 });
      if (!r.ok) return res.status(500).json({ success: false, error: failureText(r, "Failed to list FC params", "Invalid compare response") });
      {
        try {
          const parsed: any = r.data;
          const fcParams = Array.isArray(parsed.params) ? parsed.params : [];
          const fcMap = new Map<string, number>();
          for (const item of fcParams) {
            const name = String(item?.name || "").toUpperCase();
            const value = Number(item?.value);
            if (name && Number.isFinite(value)) fcMap.set(name, value);
          }

          const mismatched: Array<{ name: string; expected: number; actual: number }> = [];
          const missingOnFc: Array<{ name: string; expected: number }> = [];
          const matched: Array<{ name: string; expected: number; actual: number }> = [];
          const inputNames = new Set<string>();

          for (const row of inputList) {
            const name = String(row?.name || "").trim().toUpperCase();
            const expected = Number(row?.value);
            if (!name || !Number.isFinite(expected)) continue;
            inputNames.add(name);
            const actual = fcMap.get(name);
            if (actual == null) {
              missingOnFc.push({ name, expected });
              continue;
            }
            if (Math.abs(actual - expected) > tolerance) mismatched.push({ name, expected, actual });
            else matched.push({ name, expected, actual });
          }

          const missingInInput = Array.from(fcMap.keys())
            .filter((name) => !inputNames.has(name))
            .slice(0, 200);

          res.json({
            success: true,
            tolerance,
            inputCount: inputNames.size,
            fcCount: fcMap.size,
            matchedCount: matched.length,
            mismatchCount: mismatched.length,
            missingOnFcCount: missingOnFc.length,
            missingInInputCount: missingInInput.length,
            mismatched,
            missingOnFc,
            missingInInput,
          });
        } catch {
          return res.status(500).json({ success: false, error: "Invalid compare response" });
        }
      }
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Parameter compare failed" });
    }
  });

  app.get("/api/mavlink/calibration/status", async (_req, res) => {
    res.json({ success: true, calibration: calibrationState });
  });

  app.post("/api/mavlink/calibration/start", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const mode = String(req.body?.mode || "").trim().toLowerCase();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!["compass", "accel", "radio", "esc", "gyro", "baro", "level"].includes(mode)) {
        return res.status(400).json({ success: false, error: "mode must be compass|accel|radio|esc|gyro|baro|level" });
      }
      if (!(await requireDisarmed(connectionString, res))) return;

      calibrationState[mode].status = "running";
      calibrationState[mode].lastRunAt = new Date().toISOString();
      calibrationState[mode].message = "Calibration command sent";
      scheduleRuntimeStatePersist();

      const r = await getVehicleAdapter({ connectionString }).startCalibration(connectionString, mode as CalibrationMode, { timeoutS: 10 });
      if (r.ok) {
        const ack = r.data.ack ?? null;
        calibrationState[mode].status = "completed";
        calibrationState[mode].ack = ack;
        calibrationState[mode].message = "Calibration accepted";
        scheduleRuntimeStatePersist();
        void appendCloudDocument("calibration_events", { mode, status: "completed", connectionString, ack, timestamp: new Date().toISOString() }, { session: requestSession(req) }).catch(logCloudErr);
        return res.json({ success: true, mode, ack });
      }
      calibrationState[mode].status = "failed";
      calibrationState[mode].message = failureText(r, "Calibration failed", "Invalid calibration bridge response");
      scheduleRuntimeStatePersist();
      return res.status(500).json({ success: false, error: calibrationState[mode].message });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Calibration start failed" });
    }
  });

  app.post("/api/mavlink/calibration/cancel", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const r = await getVehicleAdapter({ connectionString }).cancelCalibration(connectionString, { timeoutS: 8 });
      if (r.ok) {
        const ack = r.data.ack ?? null;
        for (const m of ["compass", "accel", "radio", "esc", "gyro", "baro", "level"]) {
          calibrationState[m].status = "idle";
          calibrationState[m].message = "Cancelled/reset";
          calibrationState[m].ack = ack;
        }
        scheduleRuntimeStatePersist();
        return res.json({ success: true, ack });
      }
      return res.status(500).json({ success: false, error: failureText(r, "Cancel failed", "Invalid calibration bridge response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Calibration cancel failed" });
    }
  });

  app.get("/api/mavlink/mode-mapping", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const names = MODE_MAPPING_PARAMS;
      const mapping: Record<string, number | null> = {};
      for (const name of names) {
        const result = await getParamVia(connectionString, name, 6);
        mapping[name] = result.ok ? Number(result.data?.value) : null;
      }
      res.json({ success: true, mapping });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to read mode mapping" });
    }
  });

  app.post("/api/mavlink/mode-mapping/apply", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const mapping = req.body?.mapping || {};
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const entries = Object.entries(mapping).filter(([k, v]) => typeof v === "number" && Number.isFinite(v));
      if (!entries.length) return res.status(400).json({ success: false, error: "mapping values are required" });
      // It used to write any parameter named in the body.
      const unknown = entries.map(([k]) => String(k).toUpperCase()).filter((k) => !MODE_MAPPING_PARAMS.includes(k));
      if (unknown.length) return res.status(400).json({ success: false, error: `not a mode-mapping parameter: ${unknown.join(", ")}` });
      if (!(await requireDisarmed(connectionString, res))) return;

      const applied: any[] = [];
      const failed: any[] = [];
      for (const [name, value] of entries) {
        const result = await setParamVia(connectionString, String(name).toUpperCase(), Number(value), 6);
        if (result.ok) applied.push({ name, value: Number(result.data?.value ?? value) });
        else failed.push({ name, value, error: result.error || "set failed" });
      }

      res.json({ success: true, applied, failed });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to apply mode mapping" });
    }
  });

  // Airframe detection and the motor-matrix script upload go through the vehicle
  // adapter (detectAirframe / uploadScript: scripts/mavlink_airframe.py for the
  // bridge adapter), in the same result shape as the other runners.
  const AIRFRAME_INVALID = "Invalid airframe bridge response";

  /**
   * Validates an apply/reconfigure request before anything touches the vehicle:
   * known profile, a flyable geometry for scripting-matrix frames, a known ESC protocol.
   */
  type AirframeRequest = { ok: true; profileId: string; profile: AirframeProfile; params: Record<string, number>; lua: string | null };
  const parseAirframeRequest = (body: any): AirframeRequest | { ok: false; error: string } => {
    const profileId = String(body?.profileId || "").trim().toLowerCase();
    const profile = Object.prototype.hasOwnProperty.call(AIRFRAME_PROFILES, profileId) ? AIRFRAME_PROFILES[profileId] : undefined;
    if (!profile) return { ok: false, error: "Unknown airframe profile" };
    const params: Record<string, number> = { ...profile.params };
    if (body?.escProtocol !== undefined && body?.escProtocol !== null && body?.escProtocol !== "") {
      const key = String(body.escProtocol).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(ESC_PROTOCOLS, key)) {
        return { ok: false, error: `escProtocol must be one of: ${Object.keys(ESC_PROTOCOLS).join(", ")}` };
      }
      params.MOT_PWM_TYPE = ESC_PROTOCOLS[key];
    }
    let lua: string | null = null;
    if (profile.motorMatrix) {
      const geometry: MotorGeometry[] = body?.geometry === undefined ? profile.motorMatrix.geometry : body.geometry;
      const problems = validateGeometry(geometry);
      if (problems.length) return { ok: false, error: `geometry: ${problems.join("; ")}` };
      if (geometry.length !== profile.motors) return { ok: false, error: `geometry must have ${profile.motors} motors for ${profile.name}` };
      lua = generateMotorMatrixLua(geometry, profileId);
    } else if (body?.geometry !== undefined) {
      return { ok: false, error: "geometry applies only to scripting-matrix profiles" };
    }
    return { ok: true, profileId, profile, params, lua };
  };

  /** Puts the generated motor-matrix script on the flight controller (MAVFTP). */
  const uploadMotorMatrix = async (connectionString: string, lua: string, scriptName: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "mouse-matrix-"));
    const file = path.join(dir, scriptName);
    try {
      await writeFile(file, lua, "utf8");
      return asLegacyResult(
        await getVehicleAdapter({ connectionString }).uploadScript(connectionString, file, scriptName, { timeoutS: 8 }),
        AIRFRAME_INVALID,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  const setParams = async (connectionString: string, params: Record<string, number>) => {
    const applied: Array<{ name: string; value: number }> = [];
    const failed: Array<{ name: string; value: number; error: string }> = [];
    for (const [key, value] of Object.entries(params)) {
      const result = await setParamVia(connectionString, String(key).toUpperCase(), Number(value), 6);
      if (result.ok) applied.push({ name: key, value: Number(result.data?.value ?? value) });
      else failed.push({ name: key, value, error: result.error || "set failed" });
    }
    return { applied, failed };
  };

  app.get("/api/mavlink/airframe/profiles", async (_req, res) => {
    const profiles = Object.fromEntries(
      Object.entries(AIRFRAME_PROFILES).map(([id, p]) => [id, { ...p, script: p.motorMatrix ? generateMotorMatrixLua(p.motorMatrix.geometry, id) : undefined }]),
    );
    res.json({ success: true, profiles, escProtocols: Object.keys(ESC_PROTOCOLS) });
  });

  // What the flight controller is configured as: frame class/type, motor count and which output drives which motor.
  app.get("/api/mavlink/airframe/detect", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const result = asLegacyResult(await getVehicleAdapter({ connectionString }).detectAirframe(connectionString, { timeoutS: 8 }), AIRFRAME_INVALID);
      if (!result.ok) return res.status(502).json({ success: false, error: result.error || "Airframe detection failed" });
      const airframe = detectAirframe(result.data?.params ?? {});
      res.json({ success: true, airframe, mavType: result.data?.mavType ?? null, missingParams: result.data?.missing ?? [] });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Airframe detection failed" });
    }
  });

  /**
   * Shared by apply and reconfigure: disarmed check, then the motor-matrix
   * script (if any) BEFORE any parameter, so a failed upload leaves the frame
   * as it was. Returns null when it already answered (409/502).
   */
  const applyAirframeBase = async (connectionString: string, parsed: AirframeRequest, res: any) => {
    if (!(await requireDisarmed(connectionString, res))) return null;
    let script: null | { remotePath: string; bytes: number } = null;
    if (parsed.lua && parsed.profile.motorMatrix) {
      const up = await uploadMotorMatrix(connectionString, parsed.lua, parsed.profile.motorMatrix.scriptName);
      if (!up.ok) {
        res.status(502).json({
          success: false,
          error: `Motor-matrix script upload failed, nothing was changed: ${up.error || "unknown error"}. ` +
            `Copy the script (GET /api/mavlink/airframe/profiles) to the SD card's APM/scripts/ folder, then apply again.`,
        });
        return null;
      }
      script = { remotePath: up.data?.remotePath, bytes: up.data?.bytes };
    }
    const { applied, failed } = await setParams(connectionString, parsed.params);
    return { applied, failed, script };
  };

  const rebootIf = async (connectionString: string, wanted: boolean, failedCount: number, timeout: string) => {
    if (!wanted) return null;
    // A partly written frame is not rebooted into: the operator sees the failures first.
    if (failedCount > 0) return { success: false, error: "not rebooted: some parameters failed to write" };
    const r = await vehicleCommandVia(connectionString, { action: "reboot" }, Number(timeout));
    return r.ok ? { success: true } : { success: false, error: r.error || "reboot failed" };
  };

  app.post("/api/mavlink/airframe/apply", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const rebootAfter = req.body?.rebootAfter !== false;
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const parsed = parseAirframeRequest(req.body);
      if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
      const base = await applyAirframeBase(connectionString, parsed, res);
      if (!base) return;
      const reboot = await rebootIf(connectionString, rebootAfter, base.failed.length, "6");
      res.json({
        success: true,
        profileId: parsed.profileId,
        profileName: parsed.profile.name,
        firmware: parsed.profile.firmware,
        motors: parsed.profile.motors,
        applied: base.applied,
        failed: base.failed,
        script: base.script,
        reboot,
        notes: parsed.profile.notes,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to apply airframe profile" });
    }
  });

  app.post("/api/mavlink/airframe/reconfigure", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const optionalProfiles = Array.isArray(req.body?.optionalProfiles)
        ? req.body.optionalProfiles.map((x: any) => String(x || "").trim()).filter(Boolean)
        : [];
      const rebootAfter = req.body?.rebootAfter !== false;
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const parsed = parseAirframeRequest(req.body);
      if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
      const profileId = parsed.profileId;
      const profile = parsed.profile;

      const base = await applyAirframeBase(connectionString, parsed, res);
      if (!base) return;
      const baseApplied = base.applied;
      const baseFailed = base.failed;

      const optionalApplied: Array<{ profileId: string; name: string; value: number }> = [];
      const optionalFailed: Array<{ profileId: string; name: string; value: number; error: string }> = [];
      for (const optionalProfileId of optionalProfiles) {
        const p = OPTIONAL_HARDWARE_PROFILES[optionalProfileId];
        if (!p) {
          optionalFailed.push({ profileId: optionalProfileId, name: "*", value: 0, error: "profile not found" });
          continue;
        }
        for (const item of p) {
          const result = await setParamVia(connectionString, item.name, item.value, 6);
          if (result.ok) optionalApplied.push({ profileId: optionalProfileId, name: item.name, value: item.value });
          else optionalFailed.push({ profileId: optionalProfileId, name: item.name, value: item.value, error: result.error || "set failed" });
        }
      }

      const reboot = await rebootIf(connectionString, rebootAfter, baseFailed.length + optionalFailed.length, "8");

      res.json({
        success: true,
        profileId,
        profileName: profile.name,
        baseApplied,
        baseFailed,
        script: base.script,
        optionalProfiles,
        optionalApplied,
        optionalFailed,
        reboot,
        checklist: [
          "Run accelerometer + compass calibration",
          "Run radio and ESC calibration",
          "Verify motor order before arming",
          "Confirm frame type in HUD after reboot",
        ],
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to run airframe reconfigure workflow" });
    }
  });

  app.get("/api/mavlink/optional-hardware/profiles", async (_req, res) => {
    res.json({ success: true, profiles: OPTIONAL_HARDWARE_PROFILES });
  });

  app.post("/api/mavlink/optional-hardware/apply", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const profileId = String(req.body?.profileId || "").trim();
      if (!connectionString || !profileId) return res.status(400).json({ success: false, error: "connectionString and profileId are required" });
      const profile = OPTIONAL_HARDWARE_PROFILES[profileId];
      if (!profile) return res.status(404).json({ success: false, error: "profile not found" });
      if (!(await requireDisarmed(connectionString, res))) return;
      const applied: any[] = [];
      const failed: any[] = [];
      for (const item of profile) {
        const result = await setParamVia(connectionString, item.name, item.value, 6);
        if (result.ok) applied.push(item);
        else failed.push({ ...item, error: result.error || "set failed" });
      }
      res.json({ success: true, profileId, applied, failed });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to apply optional hardware profile" });
    }
  });

  app.get("/api/mavlink/inspector/snapshot", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const timeout = Math.max(2, Math.min(12, Number(req.query.timeout || 6)));
      const r = await getVehicleAdapter({ connectionString }).inspect(connectionString, { timeoutS: timeout });
      if (r.ok) return res.json(r.data);
      return res.status(500).json({ success: false, error: failureText(r, "Inspector snapshot failed", "Invalid inspector response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Inspector snapshot failed" });
    }
  });

  /**
   * HAL firmware detection (read-only): the autopilot from the heartbeat, then
   * AUTOPILOT_VERSION when the vehicle answers. A vehicle that does not answer
   * still gives the heartbeat's part, with `firmware.versionStatus` saying why
   * the version is missing. `profile` is what a heartbeat-sourced hardware
   * profile would hold; nothing is stored here.
   */
  app.get("/api/mavlink/inspector/firmware", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const timeout = Math.max(2, Math.min(12, Number(req.query.timeout || 6)));
      const r = await getVehicleAdapter({ connectionString }).getFirmwareInfo(connectionString, { timeoutS: timeout });
      if (!r.ok) return res.status(502).json({ success: false, error: failureText(r, "Firmware detection failed", "Invalid inspector response") });
      const fw = r.data;
      const capabilities = fw.autopilot ? capabilitiesFor(fw.autopilot) : null;
      const profile = profileFromIdentity({ autopilot: fw.autopilot, mavAutopilot: null, mavType: fw.mavType, armed: null, capabilities }, new Date(), fw);
      res.json({ success: true, firmware: fw, capabilities, profile });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Firmware detection failed" });
    }
  });

  app.get("/api/mavlink/inspector/live", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const timeout = Math.max(2, Math.min(12, Number(req.query.timeout || 6)));
      const duration = Math.max(0.5, Math.min(5, Number(req.query.duration || 2)));
      const r = await getVehicleAdapter({ connectionString }).inspect(connectionString, { timeoutS: timeout, liveDurationS: duration });
      if (r.ok) return res.json(r.data);
      return res.status(500).json({ success: false, error: failureText(r, "Inspector live stream failed", "Invalid inspector live response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Inspector live stream failed" });
    }
  });
}
