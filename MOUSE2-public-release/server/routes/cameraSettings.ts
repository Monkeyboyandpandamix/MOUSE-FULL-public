// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { updateCameraSettingsSchema, type InsertCameraSettings } from "@shared/schema";
import { ZodError } from "zod";
import {
logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
requestSession
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

export function registerCameraSettingsRoutes(app: Express, deps: RouteDeps): void {
  // Camera Settings API (scoped by droneId query param)
  app.get("/api/camera-settings", async (req, res) => {
    try {
      const droneId = String(req.query?.droneId || "").trim() || undefined;
      const settings = await storage.getCameraSettings(droneId);
      res.json(settings || null);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch camera settings" });
    }
  });

  app.patch("/api/camera-settings", async (req, res) => {
    try {
      const droneId = String(req.body?.droneId ?? req.query?.droneId ?? "").trim() || undefined;
      const update = updateCameraSettingsSchema.parse(req.body ?? {}) as Partial<InsertCameraSettings>;
      const settings = await storage.updateCameraSettings(update, droneId);
      deps.broadcast("camera_settings", { ...settings, droneId });
      void syncCloudDocument("camera_settings", droneId || "default", settings, { session: requestSession(req) }).catch(logCloudErr);
      res.json(settings);
    } catch (error) {
      if (error instanceof ZodError) return res.status(400).json({ error: error.issues });
      res.status(500).json({ error: "Failed to update camera settings" });
    }
  });
}
