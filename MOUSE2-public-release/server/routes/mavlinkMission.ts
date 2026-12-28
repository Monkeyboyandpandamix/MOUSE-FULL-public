import { connectionIdentity } from "../mavlinkConnection";
import { createHash } from "node:crypto";
// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { safeSpawn as spawn } from "../bridge";
import { resolveAllowedPath } from "../pathGuard";
import { existsSync,mkdirSync } from "fs";
import path from "path";
import { fcStateService } from "../services/index.js";
import { PYTHON_EXEC, SCRIPTS_DIR, DATA_DIR } from "./shared";
import type { RouteDeps } from "./deps";
import { getVehicleAdapter, parseAutopilotId, autopilotOfDrone, type HalResult } from "../hal";

/**
 * The message a route reports for a failed adapter call, worded as the routes
 * did before the HAL: the bridge's error, else its stderr, else a default that
 * says whether the bridge answered at all.
 */
function failureMessage(r: Extract<HalResult<unknown>, { ok: false }>, failed: string, invalid: string): string {
  return r.error || (r.reason === "invalid-response" ? invalid : failed);
}

/** SHA-256 of the uploaded content, recorded as "applied" for drift checks.
 * This used to be the first 64 characters of the JSON, which is not a hash:
 * two missions with the same first waypoint recorded the same value. */
/**
 * The drone whose applied mission/fence hash an upload should update: the one
 * named in the request only if it is the drone on this link, else the drone
 * whose connection is this link. Recording against a drone that was not sent
 * anything would make its drift check report a mission or fence it never got.
 */
export async function droneOnLink(connectionString: string, requested: unknown): Promise<string | null> {
  const same = (a: string | null | undefined) => {
    if (!a) return false;
    try {
      return connectionIdentity(a) === connectionIdentity(connectionString);
    } catch {
      return a === connectionString;
    }
  };
  try {
    if (typeof requested === "string" && requested) {
      const d = await storage.getDrone(requested);
      return d && same(d.connectionString) ? d.id : null;
    }
    const drones = await storage.getAllDrones();
    return drones.find((d) => same(d.connectionString))?.id ?? null;
  } catch {
    return null;
  }
}

export function contentHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

export function registerMavlinkMissionRoutes(app: Express, deps: RouteDeps): void {
  app.post("/api/mavlink/fence/upload", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const zones = Array.isArray(req.body?.zones) ? req.body.zones : [];
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }
      if (!zones.length) {
        return res.status(400).json({ success: false, error: "zones are required" });
      }

      const enabledZones = zones.filter((z: any) => z?.enabled !== false);
      if (!enabledZones.length) {
        return res.status(400).json({ success: false, error: "no enabled zones to upload" });
      }

      // FENCE-KIND: the vehicle fence written here (FENCE_POINT / one polygon) is
      // a keep-in area. Sending a no-fly (exclusion) zone this way fenced the
      // vehicle inside the very area it must avoid. Exclusion zones stay with
      // the server-side enforcer; only one inclusion zone can be the vehicle fence.
      const isExclusion = (z: any) => {
        const k = String(z?.kind || z?.zoneType || z?.fenceType || "").toLowerCase();
        return k === "exclusion" || k === "exclude" || k === "no_fly" || k === "nofly" || z?.exclusion === true;
      };
      const requestedZoneId = String(req.body?.zoneId || "").trim();
      const candidates = enabledZones.filter((z: any) => !isExclusion(z));
      const primary = requestedZoneId
        ? enabledZones.find((z: any) => String(z?.id || "") === requestedZoneId)
        : candidates[0];
      if (!primary) {
        return res.status(400).json({
          success: false,
          error: requestedZoneId
            ? `Zone ${requestedZoneId} is not among the enabled zones`
            : "No enabled keep-in (inclusion) zone to upload. No-fly zones cannot be the vehicle fence; the server geofence enforces them.",
        });
      }
      if (isExclusion(primary)) {
        return res.status(400).json({
          success: false,
          error: `"${primary?.name || "This zone"}" is a no-fly (exclusion) zone. The vehicle fence is a keep-in area, so it cannot be uploaded; the server geofence enforces it.`,
        });
      }
      const notUploaded = enabledZones
        .filter((z: any) => z !== primary)
        .map((z: any) => ({ id: z?.id ?? null, name: z?.name ?? null, kind: isExclusion(z) ? "exclusion" : "inclusion" }));
      const toPoints = (zone: any): { lat: number; lng: number }[] => {
        if ((zone?.type === "custom" || zone?.type === "polygon") && Array.isArray(zone?.points)) {
          return zone.points
            .map((p: any) => ({ lat: Number(p?.lat), lng: Number(p?.lng) }))
            .filter((p: any) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
        }
        if (zone?.type === "circle" && zone?.center && Number(zone?.radius) > 0) {
          const samples = 18;
          const lat = Number(zone.center.lat);
          const lng = Number(zone.center.lng);
          const radius = Number(zone.radius);
          const out: { lat: number; lng: number }[] = [];
          for (let i = 0; i < samples; i++) {
            const a = (Math.PI * 2 * i) / samples;
            const dLat = (radius * Math.cos(a)) / 111320;
            const dLng = (radius * Math.sin(a)) / (111320 * Math.cos((lat * Math.PI) / 180));
            out.push({ lat: lat + dLat, lng: lng + dLng });
          }
          return out;
        }
        return [];
      };

      const points = toPoints(primary);
      if (points.length < 3) {
        return res.status(400).json({ success: false, error: "selected geofence cannot be converted to polygon points" });
      }

      const payload = {
        points,
        action: primary?.action || "warn",
        minAltitude: Number(primary?.minAltitude ?? 0),
        maxAltitude: Number(primary?.maxAltitude ?? 120),
        enable: true,
      };

      const result = await getVehicleAdapter({ connectionString }).uploadFence(connectionString, payload, { timeoutS: 12 });
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "Fence upload failed", "Invalid response from fence bridge") });
      }
      // FENCE-HASH: the hash of what the vehicle was sent (polygon, action and
      // altitude limits). It used to hash the zone's own `points`, which a
      // circle zone does not have, so every circle recorded the same hash and
      // a changed radius or altitude limit looked already applied.
      const fenceHash = contentHash(payload);
      void droneOnLink(connectionString, (req as any).body?.droneId).then((id) => {
        if (id) fcStateService.recordFenceApplied(id, fenceHash, (req as any).serverSession?.userId);
      });
      return res.json({
        success: true,
        uploadedPoints: result.data.uploadedPoints,
        zoneName: primary?.name || null,
        zoneId: primary?.id ?? null,
        // The vehicle holds one keep-in polygon; the rest are enforced by the server only.
        notUploaded,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Fence upload failed" });
    }
  });

  app.get("/api/mavlink/fence/download", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) {
        return res.status(400).json({ success: false, error: "connectionString is required" });
      }

      const result = await getVehicleAdapter({ connectionString }).downloadFence(connectionString, { timeoutS: 10 });
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "Fence download failed", "Invalid response from fence bridge") });
      }
      return res.json(result.data);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Fence download failed" });
    }
  });

  app.post("/api/mavlink/mission/upload", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const waypoints = Array.isArray(req.body?.waypoints) ? req.body.waypoints : [];
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!waypoints.length) return res.status(400).json({ success: false, error: "waypoints are required" });

      const result = await getVehicleAdapter({ connectionString }).uploadMission(connectionString, waypoints, { timeoutS: 14 });
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "Mission upload failed", "Invalid mission bridge response") });
      }
      const droneId = (req as any).body?.droneId;
      const missionHash = contentHash(waypoints);
      void droneOnLink(connectionString, droneId).then((id) => {
        if (id) fcStateService.recordMissionApplied(id, missionHash, (req as any).serverSession?.userId);
      });
      return res.json(result.data);
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Mission upload failed" });
    }
  });

  app.get("/api/mavlink/mission/download", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const result = await getVehicleAdapter({ connectionString }).downloadMission(connectionString, { timeoutS: 14 });
      if (result.ok) return res.json(result.data);
      return res.status(500).json({ success: false, error: failureMessage(result, "Mission download failed", "Invalid mission bridge response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Mission download failed" });
    }
  });

  // Runs the mission bridge's own checks (the same ones an upload applies:
  // altitude ceiling, null-island, per-action ranges, ArduPilot support), so
  // "valid" here means the upload will not refuse it for content. This route
  // used to have its own looser rules (500 m, null read as 0, no action checks).
  app.post("/api/mavlink/mission/validate", async (req, res) => {
    try {
      const waypoints = Array.isArray(req.body?.waypoints) ? req.body.waypoints : [];
      if (!waypoints.length) {
        return res.status(400).json({ success: false, error: "waypoints are required" });
      }
      // The autopilot named in the request; else the one in the drone's hardware
      // profile; else ArduPilot (the default this route always had).
      let autopilot = parseAutopilotId(req.body?.autopilot);
      if (!autopilot && typeof req.body?.droneId === "string" && req.body.droneId) {
        autopilot = autopilotOfDrone(await storage.getDrone(req.body.droneId));
      }
      const result = await getVehicleAdapter({ droneId: typeof req.body?.droneId === "string" ? req.body.droneId : null }).validateMission(waypoints, autopilot ?? "ardupilot");
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "Mission validation failed", "Invalid mission bridge response") });
      }
      if (result.data.valid) return res.json({ success: true, valid: true, count: waypoints.length });
      return res.status(400).json({ success: false, valid: false, errors: [result.data.error] });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Mission validation failed" });
    }
  });

  app.post("/api/mavlink/mission/diff", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const localWaypoints = Array.isArray(req.body?.waypoints) ? req.body.waypoints : [];
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!localWaypoints.length) return res.status(400).json({ success: false, error: "waypoints are required" });

      const result = await getVehicleAdapter({ connectionString }).downloadMission(connectionString, { timeoutS: 12 });
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "Failed to download FC mission", "Invalid mission diff response") });
      }
      const parsed = result.data;
      const fcWaypoints = Array.isArray(parsed.waypoints) ? parsed.waypoints : [];
      const maxLen = Math.max(fcWaypoints.length, localWaypoints.length);
      const changes: any[] = [];
      const eq = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

      for (let i = 0; i < maxLen; i++) {
        const local = localWaypoints[i];
        const fc = fcWaypoints[i];
        if (!local && fc) {
          changes.push({ order: i + 1, type: "remove_from_fc", fc });
          continue;
        }
        if (local && !fc) {
          changes.push({ order: i + 1, type: "add_to_fc", local });
          continue;
        }
        const localLat = Number(local?.lat);
        const localLng = Number(local?.lng);
        const localAlt = Number(local?.altitude);
        const fcLat = Number(fc?.lat);
        const fcLng = Number(fc?.lng);
        const fcAlt = Number(fc?.altitude);
        const localAction = String(local?.action || "flythrough");
        const fcAction = String(fc?.action || "flythrough");
        const changed =
          !eq(localLat, fcLat, 0.00001) ||
          !eq(localLng, fcLng, 0.00001) ||
          !eq(localAlt, fcAlt, 0.5) ||
          localAction !== fcAction;
        if (changed) {
          changes.push({
            order: i + 1,
            type: "update",
            local: { lat: localLat, lng: localLng, altitude: localAlt, action: localAction },
            fc: { lat: fcLat, lng: fcLng, altitude: fcAlt, action: fcAction },
          });
        }
      }

      res.json({
        success: true,
        identical: changes.length === 0,
        localCount: localWaypoints.length,
        fcCount: fcWaypoints.length,
        changes,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Mission diff failed" });
    }
  });

  app.post("/api/mavlink/rally/upload", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const points = Array.isArray(req.body?.points) ? req.body.points : [];
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });

      const result = await getVehicleAdapter({ connectionString }).uploadRally(connectionString, points, { timeoutS: 12 });
      if (result.ok) return res.json(result.data);
      return res.status(500).json({ success: false, error: failureMessage(result, "Rally upload failed", "Invalid rally bridge response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Rally upload failed" });
    }
  });

  app.get("/api/mavlink/rally/download", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const result = await getVehicleAdapter({ connectionString }).downloadRally(connectionString, { timeoutS: 12 });
      if (result.ok) return res.json(result.data);
      return res.status(500).json({ success: false, error: failureMessage(result, "Rally download failed", "Invalid rally bridge response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Rally download failed" });
    }
  });

  app.get("/api/mavlink/dataflash/list", async (req, res) => {
    try {
      const connectionString = String(req.query.connectionString || "").trim();
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      const result = await getVehicleAdapter({ connectionString }).listLogs(connectionString, { timeoutS: 10 });
      if (result.ok) return res.json(result.data);
      return res.status(500).json({ success: false, error: failureMessage(result, "Failed to list DataFlash logs", "Invalid DataFlash list response") });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to list DataFlash logs" });
    }
  });

  app.post("/api/mavlink/dataflash/download", async (req, res) => {
    try {
      const connectionString = String(req.body?.connectionString || "").trim();
      const logId = Number(req.body?.logId);
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      if (!Number.isFinite(logId)) return res.status(400).json({ success: false, error: "logId is required" });
      const logsDir = path.join(DATA_DIR, "dataflash");
      mkdirSync(logsDir, { recursive: true });
      const outPath = path.join(logsDir, `log-${logId}-${Date.now()}.bin`);
      const result = await getVehicleAdapter({ connectionString }).downloadLog(connectionString, logId, outPath, { timeoutS: 12 });
      if (!result.ok) {
        return res.status(500).json({ success: false, error: failureMessage(result, "DataFlash download failed", "Invalid DataFlash download response") });
      }
      const name = path.basename(result.data.output || outPath);
      return res.json({ success: true, logId, size: result.data.size, file: name, filePath: outPath, downloadUrl: `/api/mavlink/dataflash/file/${name}` });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "DataFlash download failed" });
    }
  });

  app.get("/api/mavlink/dataflash/file/:name", async (req, res) => {
    try {
      const safeName = path.basename(String(req.params.name || ""));
      const filePath = path.resolve(DATA_DIR, "dataflash", safeName);
      if (!existsSync(filePath)) return res.status(404).json({ success: false, error: "File not found" });
      res.download(filePath);
    } catch {
      res.status(500).json({ success: false, error: "Failed to download file" });
    }
  });

  app.post("/api/mavlink/dataflash/analyze", async (req, res) => {
    try {
      let filePath: string;
      try {
        // RI-SEC2: only log files inside the allowed roots.
        filePath = resolveAllowedPath(String(req.body?.filePath || ""), { extensions: [".bin", ".log", ".tlog"] });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: `filePath rejected: ${e?.message}` });
      }
      const py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_dataflash.py"), "analyze", "--file", filePath]);
      let out = "";
      let err = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr.on("data", (d: Buffer) => (err += d.toString()));
      py.on("close", (_code: number | null, signal: NodeJS.Signals | null) => {
        if (signal === "SIGKILL") return res.status(504).json({ success: false, error: "DataFlash analysis did not finish in time and was stopped" });
        try {
          const parsed = JSON.parse((out || "").trim() || "{}");
          if (parsed?.success) return res.json(parsed);
          return res.status(500).json({ success: false, error: parsed?.error || err || "DataFlash analysis failed" });
        } catch {
          return res.status(500).json({ success: false, error: err || "Invalid DataFlash analysis response" });
        }
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "DataFlash analysis failed" });
    }
  });

  app.post("/api/mavlink/dataflash/replay", async (req, res) => {
    try {
      let filePath: string;
      try {
        // RI-SEC2: only log files inside the allowed roots.
        filePath = resolveAllowedPath(String(req.body?.filePath || ""), { extensions: [".bin", ".log", ".tlog"] });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: `filePath rejected: ${e?.message}` });
      }
      const py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_dataflash.py"), "analyze", "--file", filePath]);
      let out = "";
      let err = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr.on("data", (d: Buffer) => (err += d.toString()));
      py.on("close", (_code: number | null, signal: NodeJS.Signals | null) => {
        if (signal === "SIGKILL") return res.status(504).json({ success: false, error: "Replay parsing did not finish in time and was stopped" });
        try {
          const parsed = JSON.parse((out || "").trim() || "{}");
          if (!parsed?.success) return res.status(500).json({ success: false, error: parsed?.error || err || "Replay parse failed" });
          const analysis = parsed.analysis || {};
          const gpsTrack = Array.isArray(analysis.gpsTrack) ? analysis.gpsTrack : [];
          const keyframes = gpsTrack
            .map((p: any, i: number) => ({
              i: i + 1,
              lat: Number(p.lat),
              lng: Number(p.lng),
              alt: Number.isFinite(Number(p.alt)) ? Number(p.alt) : null,
              t: Number.isFinite(Number(p.t)) ? Number(p.t) : null,
            }))
            .filter((p: any) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
          const geojson = {
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: keyframes.map((k: any) => [k.lng, k.lat, Number.isFinite(k.alt) ? k.alt : 0]),
                },
                properties: {
                  file: analysis.file,
                  pointCount: keyframes.length,
                  durationSecApprox: analysis.durationSecApprox ?? null,
                },
              },
            ],
          };
          return res.json({ success: true, replay: { keyframes, geojson, summary: { file: analysis.file, pointCount: keyframes.length, durationSecApprox: analysis.durationSecApprox ?? null } } });
        } catch {
          return res.status(500).json({ success: false, error: err || "Invalid replay response" });
        }
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "DataFlash replay failed" });
    }
  });

  app.post("/api/mavlink/geotag/run", async (req, res) => {
    try {
      const imagesDir = String(req.body?.imagesDir || "").trim();
      const logFile = String(req.body?.logFile || "").trim();
      const writeExif = Boolean(req.body?.writeExif);
      const matchModeRaw = String(req.body?.matchMode || "proportional").trim().toLowerCase();
      const matchMode = matchModeRaw === "time_offset" ? "time_offset" : "proportional";
      const timeOffsetSec = Number(req.body?.timeOffsetSec || 0);
      if (!imagesDir || !logFile) {
        return res.status(400).json({ success: false, error: "imagesDir and logFile are required" });
      }
      let safeImagesDir: string;
      let safeLogFile: string;
      try {
        // RI-SEC2: --write-exif modifies files, so both paths must be inside the allowed roots.
        safeImagesDir = resolveAllowedPath(imagesDir);
        safeLogFile = resolveAllowedPath(logFile, { extensions: [".bin", ".log", ".tlog"] });
      } catch (e: any) {
        return res.status(400).json({ success: false, error: `path rejected: ${e?.message}` });
      }
      const outDir = path.join(DATA_DIR, "geotag");
      mkdirSync(outDir, { recursive: true });
      const outJson = path.join(outDir, `geotag-${Date.now()}.json`);

      const py = spawn(PYTHON_EXEC, [
        path.join(SCRIPTS_DIR, "mavlink_geotag.py"),
        "--images-dir",
        safeImagesDir,
        "--log-file",
        safeLogFile,
        "--out-json",
        outJson,
        "--match-mode",
        matchMode,
        "--time-offset-sec",
        String(Number.isFinite(timeOffsetSec) ? timeOffsetSec : 0),
        ...(writeExif ? ["--write-exif"] : []),
      ]);
      let out = "";
      let err = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr.on("data", (d: Buffer) => (err += d.toString()));
      py.on("close", (_code: number | null, signal: NodeJS.Signals | null) => {
        if (signal === "SIGKILL") return res.status(504).json({ success: false, error: "Geotagging did not finish in time and was stopped" });
        try {
          const parsed = JSON.parse((out || "").trim() || "{}");
          if (!parsed?.success) {
            return res.status(500).json({ success: false, error: parsed?.error || err || "Geotagging failed" });
          }
          return res.json({ success: true, report: parsed, reportPath: outJson });
        } catch {
          return res.status(500).json({ success: false, error: err || "Invalid geotag response" });
        }
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Geotagging failed" });
    }
  });
}
