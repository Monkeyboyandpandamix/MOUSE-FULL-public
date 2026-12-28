// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import {
droneLocationSchema,insertDroneSchema,updateDroneSchema,type InsertDrone
} from "@shared/schema";
import { z,ZodError } from "zod";
import {
appendCloudDocument,deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
type ServerSession
} from "../sessionStore";
import { fcStateService } from "../services/index.js";
import { stampHardwareProfile, HardwareProfileConflictError } from "../hal/profile";
import {
requestSession
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

export function registerDroneRoutes(app: Express, deps: RouteDeps): void {
  // Lock-and-Follow: receives a locked-target bbox center and dispatches a single
  // gimbal+yaw nudge toward it. Best-effort: when no MAVLink connection is supplied
  // we record the intent (debug + cloud) and respond with `dispatched: false` so the
  // UI can be honest about whether the vehicle actually moved.
  const followBodySchema = z.object({
    targetId: z.string().max(128).optional().default(""),
    targetType: z.string().max(64).optional().default(""),
    yawDeg: z.coerce.number().min(-180).max(180).optional().default(0),
    pitchDeg: z.coerce.number().min(-90).max(45).optional().default(0),
    followDistance: z.coerce.number().min(1).max(100).optional().default(5),
    connectionString: z.string().max(256).optional().default(""),
  });
  app.post("/api/drone/follow", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const parsed = followBodySchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.message });
      }
      const { targetId, targetType, yawDeg, pitchDeg, followDistance, connectionString } = parsed.data;

      let dispatched = false;
      let bridgeError: string | null = null;
      const trimmedConn = connectionString.trim();
      if (trimmedConn) {
        const bridge = await deps.runMavlinkVehicleControl([
          "action",
          "--connection",
          trimmedConn,
          "--action",
          "gimbal",
          "--timeout",
          "5",
          "--pitch",
          String(pitchDeg),
          "--yaw",
          String(yawDeg),
        ]);
        dispatched = Boolean(bridge?.ok);
        bridgeError = bridge?.error || null;
      }

      deps.pushDebugEvent("info", "drone.follow", "Follow command issued", {
        userId: session.userId,
        targetId,
        targetType,
        yawDeg,
        pitchDeg,
        followDistance,
        dispatched,
      });
      void appendCloudDocument(
        "follow_commands",
        {
          targetId,
          targetType,
          yawDeg,
          pitchDeg,
          followDistance,
          dispatched,
          timestamp: new Date().toISOString(),
          requestedBy: { userId: session.userId, role: session.role, name: session.name },
        },
        { session },
      ).catch(logCloudErr);

      // A link was given but the gimbal command did not go through: that is a
      // failure (and must not take the command lease, which follows success).
      // Without a link the call only records the request (dispatched: false).
      const sendFailed = Boolean(trimmedConn) && !dispatched;
      res.status(sendFailed ? 502 : 200).json({
        success: !sendFailed,
        ...(sendFailed ? { error: `Follow gimbal command failed: ${bridgeError || "no answer from the vehicle"}` } : {}),
        action: "follow",
        dispatched,
        bridgeError,
        target: { id: targetId, type: targetType },
        yawDeg,
        pitchDeg,
        followDistance,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to dispatch follow command" });
    }
  });

  // License-plate capture: persist the cropped image + extracted text as a media asset.
  // We cap the inline base64 payload at 1.5 MB (≈1.1 MB raw) to keep the asset record
  // safely under JSON/Firestore document limits; oversize crops are rejected with 413
  // so the client can downscale and retry instead of corrupting the asset store.
  // Firestore documents have a hard 1 MiB limit; with metadata + base64 overhead
  // we cap the inline image at 700 KB so the mirrored cloud document stays under
  // that ceiling. Larger crops should be downscaled client-side before upload —
  // Firebase Storage object upload (when configured) is a future improvement.
  const PLATE_MAX_BASE64_BYTES = 700_000;
  const licensePlateSchema = z.object({
    plateText: z.string().trim().min(1).max(32),
    confidence: z.coerce.number().min(0).max(100).optional().default(0),
    imageBase64: z.string().max(PLATE_MAX_BASE64_BYTES).optional().default(""),
    droneId: z.string().max(128).optional().default(""),
    sessionId: z.string().max(128).optional().default(""),
    targetId: z.string().max(128).optional().default(""),
  });
  app.post("/api/license-plates", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      const rawImage = String(req.body?.imageBase64 || "");
      if (rawImage.length > PLATE_MAX_BASE64_BYTES) {
        return res.status(413).json({
          success: false,
          error: `image too large (${rawImage.length} > ${PLATE_MAX_BASE64_BYTES} bytes); downscale crop client-side and retry`,
        });
      }
      const parsed = licensePlateSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: parsed.error.message });
      }
      const plateText = parsed.data.plateText.toUpperCase();
      const { confidence, imageBase64, droneId: droneIdRaw, sessionId: sessionIdRaw, targetId } = parsed.data;
      const droneId = droneIdRaw || null;
      const sessionId = sessionIdRaw || null;

      const filename = `plate_${plateText.replace(/[^A-Z0-9]/g, "_")}_${Date.now()}.png`;
      const cleanBase64 = imageBase64 ? imageBase64.replace(/^data:image\/[a-z]+;base64,/, "") : "";
      const storagePath = cleanBase64 ? `data:image/png;base64,${cleanBase64}` : null;
      const asset = await storage.createMediaAsset({
        droneId,
        sessionId,
        type: "photo",
        filename,
        storagePath,
        mimeType: "image/png",
        fileSize: cleanBase64 ? Math.floor((cleanBase64.length * 3) / 4) : null,
        capturedAt: new Date().toISOString(),
        syncStatus: "pending",
        syncError: null,
      } as any);
      deps.broadcast("license_plate_captured", { asset, plateText, confidence, targetId });
      void syncCloudDocument(
        "license_plates",
        asset.id,
        { ...asset, plateText, confidence, targetId },
        { session },
      ).catch(logCloudErr);
      res.json({ success: true, asset, plateText, confidence });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to save license plate" });
    }
  });

  // Drones API
  app.get("/api/drones", async (req, res) => {
    try {
      // Backend-local storage is the authoritative catalog. Cloud sync is a replica,
      // not a competing read path, to avoid split-brain drone definitions.
      const drones = await storage.getAllDrones();
      return res.json(drones);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch drones" });
    }
  });

  app.get("/api/drones/:id", async (req, res) => {
    try {
      const drone = await storage.getDrone(req.params.id);
      if (!drone) {
        return res.status(404).json({ error: "Drone not found" });
      }
      res.json(drone);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch drone" });
    }
  });

  app.get("/api/drones/:id/fc-state", async (req, res) => {
    try {
      const drone = await storage.getDrone(req.params.id);
      if (!drone) return res.status(404).json({ error: "Drone not found" });
      const state = fcStateService.getState(req.params.id);
      res.json(state ?? { droneId: req.params.id, missionHash: null, fenceHash: null, profileHash: null, appliedAt: null, appliedBy: null });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch FC state" });
    }
  });

  app.post("/api/drones", async (req, res) => {
    try {
      const validated = insertDroneSchema.parse(req.body);
      // The server owns the profile's revision and timestamp (server/hal/profile.ts).
      if (validated.hardwareProfile !== undefined) {
        // A new drone has no earlier revision to conflict with: the client's is ignored.
        const hp = validated.hardwareProfile;
        validated.hardwareProfile = hp ? stampHardwareProfile({ ...hp, revision: undefined }, null) : null;
      }
      const existingByCallsign = await storage.getDroneByCallsign(validated.callsign);
      if (existingByCallsign) {
        return res.status(409).json({ error: `Drone callsign already exists: ${validated.callsign}` });
      }
      const drone = await storage.createDrone(validated);
      deps.broadcast("drone_added", drone);
      void syncCloudDocument("drones", drone.id, drone, { session: requestSession(req) }).catch(logCloudErr);
      res.json(drone);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to create drone" });
      }
    }
  });

  app.patch("/api/drones/:id", async (req, res) => {
    try {
      const nextCallsign = String(req.body?.callsign || "").trim();
      if (nextCallsign) {
        const existingByCallsign = await storage.getDroneByCallsign(nextCallsign);
        if (existingByCallsign && String(existingByCallsign.id) !== String(req.params.id)) {
          return res.status(409).json({ error: `Drone callsign already exists: ${nextCallsign}` });
        }
      }
      const update = updateDroneSchema.parse(req.body ?? {}) as Partial<InsertDrone>;
      if (update.hardwareProfile !== undefined) {
        const existing = await storage.getDrone(req.params.id);
        if (!existing) return res.status(404).json({ error: "Drone not found" });
        try {
          update.hardwareProfile = stampHardwareProfile(update.hardwareProfile ?? null, existing.hardwareProfile);
        } catch (e) {
          if (e instanceof HardwareProfileConflictError) {
            return res.status(409).json({ error: e.message, revision: e.actual });
          }
          throw e;
        }
      }
      const drone = await storage.updateDrone(req.params.id, update);
      if (!drone) {
        return res.status(404).json({ error: "Drone not found" });
      }
      deps.broadcast("drone_updated", drone);
      void syncCloudDocument("drones", drone.id, drone, { session: requestSession(req) }).catch(logCloudErr);
      res.json(drone);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update drone" });
    }
  });

  app.patch("/api/drones/:id/location", async (req, res) => {
    try {
      const { latitude, longitude, altitude, heading } = droneLocationSchema.parse(req.body ?? {});
      const drone = await storage.updateDroneLocation(
        req.params.id,
        latitude,
        longitude,
        altitude as number,
        heading as number,
      );
      if (!drone) {
        return res.status(404).json({ error: "Drone not found" });
      }
      deps.broadcast("drone_location", { id: drone.id, latitude, longitude, altitude, heading });
      void syncCloudDocument("drones", drone.id, drone, { session: requestSession(req) }).catch(logCloudErr);
      void syncCloudDocument("drone_locations", drone.id, {
        id: drone.id,
        latitude,
        longitude,
        altitude,
        heading,
        updatedAt: new Date().toISOString(),
      }, { session: requestSession(req) }).catch(logCloudErr);
      res.json(drone);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update drone location" });
    }
  });

  app.delete("/api/drones/:id", async (req, res) => {
    try {
      await storage.deleteDrone(req.params.id);
      deps.broadcast("drone_removed", { id: req.params.id });
      void deleteCloudDocument("drones", req.params.id).catch(logCloudErr);
      void deleteCloudDocument("drone_locations", req.params.id).catch(logCloudErr);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete drone" });
    }
  });
}
