// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { getFaaLayer, getTfrs, partTimeActive, type FaaLayerId } from "../services/faaAirspace";
import { storage } from "../storage";
import { randomBytes } from "crypto";
import { appendFile, mkdir } from "fs/promises";
import path from "path";
import {
insertMissionSchema,
insertWaypointSchema,
updateMissionSchema,
updateWaypointSchema,type InsertMission,type InsertWaypoint
} from "@shared/schema";
import { ZodError } from "zod";
import {
appendCloudDocument,deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
type ServerSession
} from "../sessionStore";
import {
hasServerPermission,
requestSession
} from "../routes/middleware";
import {
  commandService,
  MissionRunRecord,
  missionRunProgressMonitors,
  DATA_DIR,
  setMissionRunRecord,
  getMissionRun,
  listMissionRuns,
  ACTIVE_MISSION_RUN_STATUSES,
  stopMissionRunProgressMonitor,
  AirspaceZone,
  normalizeStaticGeoJsonToZones,
  normalizeRestrictedZonesFromProvider,
  haversineDistanceMeters,
  missionSegmentsIntersectZones,
} from "./shared";
import type { RouteDeps } from "./deps";
import { droneOnLink } from "./mavlinkMission";

/**
 * How long execute/stop wait for the vehicle's answer to arm, start, stop or
 * disarm before replying (12 s). A command still running then is followed in
 * the background (CMD-LATE). MOUSE_MISSION_COMMAND_TIMEOUT_MS overrides it,
 * read per request, within 100 ms to 60 s.
 */
function missionCommandTimeoutMs(): number {
  const v = Number(process.env.MOUSE_MISSION_COMMAND_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? Math.max(100, Math.min(60_000, Math.round(v))) : 12_000;
}

export function registerMissionRoutes(app: Express, deps: RouteDeps): void {
  const markMissionRunCompleted = async (
    run: MissionRunRecord,
    source: "fc_progress" | "explicit_signal",
    session?: ServerSession | null,
  ) => {
    stopMissionRunProgressMonitor(run.id);
    run.status = "completed";
    run.error = null;
    run.completedAt = new Date().toISOString();
    run.completionSource = source;
    run.updatedAt = run.completedAt;
    setMissionRunRecord(run.id, run);
    deps.broadcast("mission_execution_update", run);
    await appendCloudDocument("mission_runs", run, { session: session || null }).catch(logCloudErr);
  };

  const refreshMissionRunProgressFromFlightController = async (run: MissionRunRecord) => {
    if (run.status !== "running") return;
    const fcMission = await deps.runMissionDownloadBridge(run.connectionString);
    if (!fcMission.ok) {
      deps.pushDebugEvent("warn", "mission.progress", "Mission progress poll failed", {
        runId: run.id,
        missionId: run.missionId,
        error: fcMission.error || "Mission download bridge failed",
      });
      return;
    }

    const waypoints = Array.isArray(fcMission.data?.waypoints) ? fcMission.data.waypoints : [];
    const waypointCount = waypoints.length;
    const currentIndex = waypoints.findIndex((wp: any) => Number(wp?.current) === 1);
    run.waypointCount = waypointCount;
    run.currentWaypointIndex = currentIndex >= 0 ? currentIndex : null;
    run.progressUpdatedAt = new Date().toISOString();
    run.updatedAt = run.progressUpdatedAt;
    setMissionRunRecord(run.id, run);
    deps.broadcast("mission_execution_update", run);

    if (waypointCount > 0 && currentIndex >= waypointCount - 1) {
      await markMissionRunCompleted(run, "fc_progress", null);
    }
  };

  const missionRunPollsInFlight = new Set<string>();
  const startMissionRunProgressMonitor = (runId: string) => {
    stopMissionRunProgressMonitor(runId);
    const timer = setInterval(() => {
      const activeRun = getMissionRun(runId);
      if (!activeRun) {
        stopMissionRunProgressMonitor(runId);
        return;
      }
      if (activeRun.status !== "running") {
        stopMissionRunProgressMonitor(runId);
        return;
      }
      // One poll at a time: a mission download over a radio can take longer than
      // 4 s, and overlapping downloads on one link break each other.
      if (missionRunPollsInFlight.has(runId)) return;
      missionRunPollsInFlight.add(runId);
      refreshMissionRunProgressFromFlightController(activeRun)
        .catch((err) => console.warn(`[missions] progress poll for run ${runId} failed:`, err?.message || err))
        .finally(() => missionRunPollsInFlight.delete(runId));
    }, 4000);
    missionRunProgressMonitors.set(runId, timer);
  };

  // FAA restrictions around a route: national-security, pending and (active)
  // part-time restrictions, plus active TFRs. Live from the FAA, else the last
  // good answer, else the bundled copy of the security layers
  // (server/services/faaAirspace.ts).
  const loadMissionStaticRestrictionZones = async (
    bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number },
    includePartTime: boolean,
  ) => {
    const layers = ["national", "pending", ...(includePartTime ? ["part_time"] : [])] as FaaLayerId[];
    const results = await Promise.all(layers.map((l) => getFaaLayer(l, bbox)));
    const now = new Date();
    const zones: AirspaceZone[] = [];
    for (const r of results) {
      const features = r.layer === "part_time"
        ? r.features.filter((f) => partTimeActive((f.properties || {}) as Record<string, unknown>, now))
        : r.features;
      zones.push(...normalizeStaticGeoJsonToZones({ features }, r.label));
    }
    const tfr = await getTfrs(bbox);
    zones.push(...normalizeStaticGeoJsonToZones({ features: tfr.features }, "TFR"));
    return zones;
  };

  const fetchMissionLiveRestrictionZones = async (bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number }) => {
    const apiKey = process.env.OPENAIP_API_KEY;
    if (!apiKey) return [] as AirspaceZone[];
    const apiBase = (process.env.OPENAIP_BASE_URL || "https://api.core.openaip.net/api").replace(/\/+$/, "");
    const providerUrl = new URL(`${apiBase}/airspaces`);
    providerUrl.searchParams.set("bbox", `${bbox.minLng},${bbox.minLat},${bbox.maxLng},${bbox.maxLat}`);
    providerUrl.searchParams.set("limit", "250");
    // Offline or slow: the FAA layers (live, cached or bundled) still apply.
    // An unreachable OpenAIP used to fail every mission start with "fetch failed".
    try {
      const providerResp = await fetch(providerUrl.toString(), {
        headers: {
          Accept: "application/json",
          "User-Agent": "MOUSE-GCS/1.0 (Ground Control Station)",
          "x-openaip-api-key": apiKey,
          apiKey,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!providerResp.ok) return [] as AirspaceZone[];
      const raw = await providerResp.json();
      return normalizeRestrictedZonesFromProvider(raw);
    } catch (err: any) {
      deps.pushDebugEvent("warn", "mission.airspace", "OpenAIP airspace check unavailable; using FAA layers only", {
        error: err?.message || String(err),
      });
      return [] as AirspaceZone[];
    }
  };

  const estimateMissionDurationSec = (wps: Array<{ latitude: number; longitude: number; altitude: number }>) => {
    if (wps.length < 2) return 90;
    let totalDistance = 0;
    for (let i = 0; i < wps.length - 1; i++) {
      totalDistance += haversineDistanceMeters(
        { lat: Number(wps[i].latitude), lng: Number(wps[i].longitude) },
        { lat: Number(wps[i + 1].latitude), lng: Number(wps[i + 1].longitude) },
      );
    }
    const cruiseMps = 8;
    const segmentPenaltySec = wps.length * 8;
    return Math.max(60, Math.min(4 * 60 * 60, Math.round(totalDistance / cruiseMps + segmentPenaltySec)));
  };

  const saveRun = (run: MissionRunRecord) => {
    run.updatedAt = new Date().toISOString();
    setMissionRunRecord(run.id, run);
    deps.broadcast("mission_execution_update", run);
  };

  // A plain (unforced) disarm: ArduPilot and PX4 refuse it in flight, so it
  // only takes effect on a vehicle still sitting on the ground.
  const disarmAfterFailedStart = (run: MissionRunRecord, session: ServerSession) =>
    commandService.dispatchAndWait(
      {
        type: "disarm",
        payload: { connectionString: run.connectionString },
        requestedBy: { userId: session.userId, role: session.role, name: session.name },
        timeoutMs: missionCommandTimeoutMs(),
      },
      async () => deps.executeUnifiedCommand({ type: "disarm", payload: {}, connectionString: run.connectionString }),
    );

  const markRunRunning = (run: MissionRunRecord, waypointCount: number, durationSec: number) => {
    run.status = "running";
    run.expectedCompletionAt = new Date(Date.now() + durationSec * 1000).toISOString();
    run.waypointCount = waypointCount;
    run.currentWaypointIndex = null;
    run.progressUpdatedAt = null;
    saveRun(run);
    startMissionRunProgressMonitor(run.id);
  };

  app.get("/api/missions/runs", async (req, res) => {
    const activeOnly = ["1", "true", "yes"].includes(String(req.query.active || "").toLowerCase());
    const missionId = String(req.query.missionId || "").trim();
    const droneId = String(req.query.droneId || "").trim();
    const connectionString = String(req.query.connectionString || "").trim();
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const runs = listMissionRuns()
      .filter((r) => !activeOnly || ACTIVE_MISSION_RUN_STATUSES.has(r.status))
      .filter((r) => !missionId || r.missionId === missionId)
      .filter((r) => !droneId || String(r.droneId ?? "") === droneId)
      .filter((r) => !connectionString || r.connectionString === connectionString)
      .slice(0, limit);
    return res.json({ success: true, runs });
  });

  app.post("/api/missions/:id/execute", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });

      const missionId = String(req.params.id || "").trim();
      const connectionString = String(req.body?.connectionString || "").trim();
      const armBeforeStart = req.body?.armBeforeStart === true;
      if (!missionId) return res.status(400).json({ success: false, error: "mission id is required" });
      if (!connectionString) return res.status(400).json({ success: false, error: "connectionString is required" });
      // PROD-PERM: starting a mission flies the vehicle; arming it first needs arm_disarm.
      const needed: Array<"flight_control" | "arm_disarm"> = armBeforeStart ? ["flight_control", "arm_disarm"] : ["flight_control"];
      const missingPermission = needed.find((p) => !hasServerPermission(session, p));
      if (missingPermission) {
        return res.status(403).json({ success: false, error: `Insufficient permissions: ${missingPermission} required` });
      }

      const mission = await storage.getMission(missionId);
      if (!mission) return res.status(404).json({ success: false, error: "Mission not found" });
      const waypoints = (await storage.getWaypointsByMission(missionId)).sort((a, b) => a.order - b.order);
      if (!waypoints.length) return res.status(400).json({ success: false, error: "Mission has no waypoints" });

      const validationErrors: string[] = [];
      waypoints.forEach((wp, idx) => {
        const n = idx + 1;
        if (!Number.isFinite(Number(wp.latitude)) || Number(wp.latitude) < -90 || Number(wp.latitude) > 90) {
          validationErrors.push(`WP ${n}: invalid latitude`);
        }
        if (!Number.isFinite(Number(wp.longitude)) || Number(wp.longitude) < -180 || Number(wp.longitude) > 180) {
          validationErrors.push(`WP ${n}: invalid longitude`);
        }
        if (!Number.isFinite(Number(wp.altitude)) || Number(wp.altitude) < 0 || Number(wp.altitude) > 500) {
          validationErrors.push(`WP ${n}: altitude must be 0..500m`);
        }
      });
      if (validationErrors.length) {
        return res.status(400).json({ success: false, error: "Mission validation failed", validationErrors });
      }

      const routePolicy = req.body?.routePolicy && typeof req.body.routePolicy === "object" ? req.body.routePolicy : {};
      const overrideNoFlyRestrictions = routePolicy.overrideNoFlyRestrictions === true;

      const routeBbox = waypoints.reduce(
        (acc, wp) => ({
          minLat: Math.min(acc.minLat, Number(wp.latitude)),
          minLng: Math.min(acc.minLng, Number(wp.longitude)),
          maxLat: Math.max(acc.maxLat, Number(wp.latitude)),
          maxLng: Math.max(acc.maxLng, Number(wp.longitude)),
        }),
        {
          minLat: Number.POSITIVE_INFINITY,
          minLng: Number.POSITIVE_INFINITY,
          maxLat: Number.NEGATIVE_INFINITY,
          maxLng: Number.NEGATIVE_INFINITY,
        },
      );
      const expandedBbox = {
        minLng: routeBbox.minLng - 0.01,
        minLat: routeBbox.minLat - 0.01,
        maxLng: routeBbox.maxLng + 0.01,
        maxLat: routeBbox.maxLat + 0.01,
      };

      const staticZones = await loadMissionStaticRestrictionZones(expandedBbox, true);
      const liveZones = await fetchMissionLiveRestrictionZones(expandedBbox);
      const effectiveRestrictedZones = [...staticZones, ...liveZones];
      const blockers = missionSegmentsIntersectZones(waypoints, effectiveRestrictedZones);
      if (blockers.length > 0 && !overrideNoFlyRestrictions) {
        return res.status(409).json({
          success: false,
          error: "Mission route intersects restricted/no-fly airspace",
          blockedBy: blockers.slice(0, 10).map((z) => ({ id: z.id, name: z.name, type: z.type })),
          routePolicyRequired: {
            overrideNoFlyRestrictions: true,
          },
        });
      }
      if (blockers.length > 0 && overrideNoFlyRestrictions) {
        const overrideReason = String(routePolicy.overrideReason || "").trim();
        try {
          const auditDir = DATA_DIR;
          await mkdir(auditDir, { recursive: true });
          const auditLine = JSON.stringify({
            type: "no_fly_override",
            missionId,
            userId: session.userId,
            userName: session.name,
            role: session.role,
            reason: overrideReason.slice(0, 500) || "operator_override",
            blockedCount: blockers.length,
            at: new Date().toISOString(),
          }) + "\n";
          await appendFile(path.join(auditDir, "audit_no_fly_override.jsonl"), auditLine);
        } catch (auditErr: any) {
          console.error("Audit log write failed:", auditErr);
        }
      }

      const runId = `${Date.now()}-${randomBytes(4).toString("hex")}`;
      const run: MissionRunRecord = {
        id: runId,
        missionId,
        status: "uploading",
        error: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        connectionString,
        commandIds: [],
        expectedCompletionAt: null,
        completedAt: null,
        completionSource: undefined,
        waypointCount: waypoints.length,
        currentWaypointIndex: null,
        droneId: await droneOnLink(connectionString, req.body?.droneId),
      };
      setMissionRunRecord(runId, run);
      deps.broadcast("mission_execution_update", run);

      const uploadResult = await deps.runMissionUploadBridge(
        connectionString,
        waypoints.map((wp) => ({
          order: wp.order,
          lat: wp.latitude,
          lng: wp.longitude,
          altitude: wp.altitude,
          action: wp.action || "flythrough",
          actionParams: wp.actionParams || {},
        })),
      );
      if (!uploadResult.ok) {
        run.status = "failed";
        run.error = uploadResult.error || "Mission upload failed";
        run.updatedAt = new Date().toISOString();
        setMissionRunRecord(runId, run);
        deps.broadcast("mission_execution_update", run);
        return res.status(500).json({ success: false, run });
      }

      if (armBeforeStart) {
        run.status = "arming";
        run.updatedAt = new Date().toISOString();
        setMissionRunRecord(runId, run);
        deps.broadcast("mission_execution_update", run);
        const armRecord = await commandService.dispatchAndWait(
          {
            type: "arm",
            payload: { connectionString },
            requestedBy: { userId: session.userId, role: session.role, name: session.name },
            timeoutMs: missionCommandTimeoutMs(),
          },
          async () => deps.executeUnifiedCommand({ type: "arm", payload: {}, connectionString }),
        );
        run.commandIds.push(armRecord.id);
        if (armRecord.status !== "acked") {
          run.status = "failed";
          run.error = armRecord.error || "Failed to arm before mission start";
          if (armRecord.status === "timed_out") {
            // CMD-LATE: the arm bridge keeps running after the timeout. If the
            // vehicle arms late, it would sit armed on the ground with no mission.
            run.error = "Arming did not answer in time; if the vehicle arms late, the server disarms it again";
            void commandService
              .settled(armRecord.id)
              .then(async (late) => {
                if (late?.status !== "acked") return;
                const disarm = await disarmAfterFailedStart(run, session);
                const current = getMissionRun(runId) ?? run;
                current.commandIds = [...(current.commandIds || []), disarm.id];
                current.error = disarm.status === "acked"
                  ? "Arming answered late; the vehicle was disarmed again"
                  : "Arming answered late and disarming failed: check the vehicle is disarmed";
                saveRun(current);
              })
              .catch((err) => console.warn(`[missions] late-arm check for run ${runId} failed:`, err?.message || err));
          }
          saveRun(run);
          return res.status(500).json({ success: false, run, armCommand: armRecord });
        }
      }

      run.status = "starting";
      run.updatedAt = new Date().toISOString();
      setMissionRunRecord(runId, run);
      deps.broadcast("mission_execution_update", run);
      const startRecord = await commandService.dispatchAndWait(
        {
          type: "mission_start",
          payload: { connectionString },
          requestedBy: { userId: session.userId, role: session.role, name: session.name },
          timeoutMs: missionCommandTimeoutMs(),
        },
        async () => deps.executeUnifiedCommand({ type: "mission_start", payload: {}, connectionString }),
      );
      run.commandIds.push(startRecord.id);
      const durationSec = estimateMissionDurationSec(waypoints);
      if (startRecord.status === "timed_out") {
        // CMD-LATE: no answer yet, but the start bridge is still working. Wait for
        // its real outcome in the background: a late start means the vehicle is
        // flying the mission, so the run must show it (and offer Stop).
        run.error = "The vehicle has not answered the mission start yet; waiting for it";
        saveRun(run);
        void commandService
          .settled(startRecord.id)
          .then(async (late) => {
            const current = getMissionRun(runId) ?? run;
            if (current.status !== "starting") return; // stopped meanwhile
            if (late?.status === "acked") {
              current.error = null;
              markRunRunning(current, waypoints.length, durationSec);
              void appendCloudDocument("mission_runs", current, { session }).catch(logCloudErr);
              return;
            }
            current.status = "failed";
            current.error = late?.status === "failed"
              ? late.error || "Failed to start mission"
              : "The vehicle never answered the mission start: check what it is doing";
            if (armBeforeStart) {
              const disarm = await disarmAfterFailedStart(current, session);
              current.commandIds = [...(current.commandIds || []), disarm.id];
              current.error += disarm.status === "acked"
                ? " (the vehicle was disarmed again)"
                : " (disarming again failed: check the vehicle is disarmed)";
            }
            saveRun(current);
          })
          .catch((err) => console.warn(`[missions] late-start check for run ${runId} failed:`, err?.message || err));
        return res.status(202).json({ success: true, pending: true, run, startCommand: startRecord });
      }
      if (startRecord.status !== "acked") {
        run.status = "failed";
        run.error = startRecord.error || "Failed to start mission";
        // COV7-MSTART: do not leave a vehicle this run armed sitting armed on the ground.
        // A plain (unforced) disarm: ArduPilot and PX4 refuse it in flight, so if the start
        // did happen and only its ACK was lost, this changes nothing.
        if (armBeforeStart) {
          const disarmRecord = await disarmAfterFailedStart(run, session);
          run.commandIds.push(disarmRecord.id);
          run.error += disarmRecord.status === "acked"
            ? " (the vehicle was disarmed again)"
            : " (disarming again failed: check the vehicle is disarmed)";
        }
        run.updatedAt = new Date().toISOString();
        setMissionRunRecord(runId, run);
        deps.broadcast("mission_execution_update", run);
        return res.status(500).json({ success: false, run, startCommand: startRecord });
      }

      run.error = null;
      markRunRunning(run, waypoints.length, durationSec);
      void appendCloudDocument("mission_runs", run, { session }).catch(logCloudErr);
      return res.json({ success: true, run });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Mission execution failed" });
    }
  });

  app.get("/api/missions/runs/:runId", async (req, res) => {
    const run = getMissionRun(String(req.params.runId || "").trim());
    if (!run) return res.status(404).json({ success: false, error: "Mission run not found" });
    return res.json({ success: true, run });
  });

  app.post("/api/missions/runs/:runId/stop", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const run = getMissionRun(String(req.params.runId || "").trim());
      if (!run) return res.status(404).json({ success: false, error: "Mission run not found" });

      const stopRecord = await commandService.dispatchAndWait(
        {
          type: "mission_stop",
          payload: { connectionString: run.connectionString },
          requestedBy: { userId: session.userId, role: session.role, name: session.name },
          timeoutMs: missionCommandTimeoutMs(),
        },
        async () => deps.executeUnifiedCommand({ type: "mission_stop", payload: {}, connectionString: run.connectionString }),
      );
      run.commandIds.push(stopRecord.id);
      run.status = stopRecord.status === "acked" ? "stopped" : "failed";
      run.error = stopRecord.status === "acked" ? null : stopRecord.error || "Failed to stop mission";
      run.updatedAt = new Date().toISOString();
      stopMissionRunProgressMonitor(run.id);
      setMissionRunRecord(run.id, run);
      deps.broadcast("mission_execution_update", run);
      return res.json({ success: stopRecord.status === "acked", run, stopCommand: stopRecord });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Mission stop failed" });
    }
  });

  app.post("/api/missions/runs/:runId/complete", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const run = getMissionRun(String(req.params.runId || "").trim());
      if (!run) return res.status(404).json({ success: false, error: "Mission run not found" });
      if (run.status !== "running") {
        return res.status(409).json({ success: false, error: `Mission run is in '${run.status}' state` });
      }
      await markMissionRunCompleted(run, "explicit_signal", session);
      return res.json({ success: true, run });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Mission completion update failed" });
    }
  });

  // Missions API
  app.get("/api/missions", async (req, res) => {
    try {
      const missions = await storage.getAllMissions();
      res.json(missions);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch missions" });
    }
  });

  app.get("/api/missions/:id", async (req, res) => {
    try {
      const mission = await storage.getMission(req.params.id);
      if (!mission) {
        return res.status(404).json({ error: "Mission not found" });
      }
      res.json(mission);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch mission" });
    }
  });

  app.post("/api/missions", async (req, res) => {
    try {
      const validated = insertMissionSchema.parse(req.body);
      const mission = await storage.createMission(validated);
      void syncCloudDocument("missions", mission.id, mission, { session: requestSession(req) }).catch(logCloudErr);
      res.json(mission);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create mission" });
      }
    }
  });

  app.patch("/api/missions/:id", async (req, res) => {
    try {
      const mission = await storage.updateMission(req.params.id, updateMissionSchema.parse(req.body ?? {}) as Partial<InsertMission>);
      if (!mission) {
        return res.status(404).json({ error: "Mission not found" });
      }
      void syncCloudDocument("missions", mission.id, mission, { session: requestSession(req) }).catch(logCloudErr);
      res.json(mission);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update mission" });
    }
  });

  app.delete("/api/missions/:id", async (req, res) => {
    try {
      await storage.deleteMission(req.params.id);
      void deleteCloudDocument("missions", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete mission" });
    }
  });

  // Waypoints API
  app.get("/api/missions/:missionId/waypoints", async (req, res) => {
    try {
      const waypoints = await storage.getWaypointsByMission(req.params.missionId);
      res.json(waypoints);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch waypoints" });
    }
  });

  app.post("/api/waypoints", async (req, res) => {
    try {
      const validated = insertWaypointSchema.parse(req.body);
      const waypoint = await storage.createWaypoint(validated);
      void syncCloudDocument("waypoints", waypoint.id, waypoint, { session: requestSession(req) }).catch(logCloudErr);
      res.json(waypoint);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create waypoint" });
      }
    }
  });

  app.patch("/api/waypoints/:id", async (req, res) => {
    try {
      const waypoint = await storage.updateWaypoint(req.params.id, updateWaypointSchema.parse(req.body ?? {}) as Partial<InsertWaypoint>);
      if (!waypoint) {
        return res.status(404).json({ error: "Waypoint not found" });
      }
      void syncCloudDocument("waypoints", waypoint.id, waypoint, { session: requestSession(req) }).catch(logCloudErr);
      res.json(waypoint);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update waypoint" });
    }
  });

  app.delete("/api/waypoints/:id", async (req, res) => {
    try {
      await storage.deleteWaypoint(req.params.id);
      void deleteCloudDocument("waypoints", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete waypoint" });
    }
  });
}
