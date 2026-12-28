// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import {
insertSettingsSchema
} from "@shared/schema";
import { ZodError } from "zod";
import {
logCloudErr,syncCloudDocument
} from "../cloudSync";
import {
getAppConfigSnapshot,
getAppConfigValue,
setAppConfigValue,
patchAppConfig,
isKnownAppConfigKey,APP_CONFIG_KEY_LIST
} from "../services/appConfigService.js";
import {
requestSession,requireAuth,
requirePermission
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

const RESERVED_SETTING_KEYS = new Set(["admin_user_groups"]);

export function registerAppConfigRoutes(app: Express, deps: RouteDeps): void {
  // Runtime config API - returns device role for Pi vs Ground Control detection
  app.get("/api/runtime-config", async (req, res) => {
    const deviceRole = process.env.DEVICE_ROLE || "GROUND";
    const mavlinkDefaults = deviceRole === "ONBOARD" ? {
      connectionString: "/dev/ttyACM0",
      baudRate: 115200,
    } : null;
    
    res.json({
      deviceRole,
      mavlinkDefaults,
      isOnboard: deviceRole === "ONBOARD",
    });
  });

  // ── Unified App Config ────────────────────────────────────────────────
  // Single source of truth for client/operator-facing settings (theme, GUI
  // layout, hardware/GPIO, primary camera, ML stabilization, base location,
  // input mappings, etc). All writes also mirror to Firebase RTDB at
  // /app_config/<key> and broadcast `app_config_updated` over WS so every
  // connected GCS reflects the change in-flight.

  // Anyone authenticated can read the snapshot (the values are needed to
  // render UI). Writes are gated below by system_settings permission.
  app.get("/api/app-config", requireAuth, async (_req, res) => {
    try {
      const snapshot = await getAppConfigSnapshot();
      res.json({ success: true, snapshot, keys: APP_CONFIG_KEY_LIST });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message || "Failed to load app config" });
    }
  });

  app.get("/api/app-config/:key", requireAuth, async (req, res) => {
    try {
      const key = String(req.params.key);
      if (!isKnownAppConfigKey(key)) {
        return res.status(404).json({ success: false, error: `Unknown key: ${key}` });
      }
      const value = await getAppConfigValue(key);
      res.json({ success: true, key, value });
    } catch (err: any) {
      res.status(500).json({ success: false, error: err?.message });
    }
  });

  app.put("/api/app-config/:key", requirePermission("system_settings"), async (req, res) => {
    try {
      const key = String(req.params.key);
      if (!isKnownAppConfigKey(key)) {
        return res.status(404).json({ success: false, error: `Unknown key: ${key}` });
      }
      const session = requestSession(req);
      const value = (req.body && Object.prototype.hasOwnProperty.call(req.body, "value"))
        ? req.body.value
        : req.body;
      const stored = await setAppConfigValue(key, value, {
        actorUserId: session?.userId ?? null,
        actorRole: session?.role ?? null,
      });
      res.json({ success: true, key, value: stored });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || "Failed to save" });
    }
  });

  app.patch("/api/app-config", requirePermission("system_settings"), async (req, res) => {
    try {
      const patch = (req.body && typeof req.body === "object" && req.body.patch && typeof req.body.patch === "object")
        ? req.body.patch
        : req.body;
      if (!patch || typeof patch !== "object") {
        return res.status(400).json({ success: false, error: "Body must be {key:value,...} or {patch:{...}}" });
      }
      const session = requestSession(req);
      const snapshot = await patchAppConfig(patch as Record<string, unknown>, {
        actorUserId: session?.userId ?? null,
        actorRole: session?.role ?? null,
      });
      res.json({ success: true, snapshot });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err?.message || "Failed to apply patch" });
    }
  });

  // Settings API
  app.get("/api/settings/:category", async (req, res) => {
    try {
      const settings = await storage.getSettingsByCategory(req.params.category);
      res.json(settings);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch settings" });
    }
  });

  app.post("/api/settings", async (req, res) => {
    try {
      const validated = insertSettingsSchema.parse(req.body);
      // Keys owned by routes with a stricter permission (user groups need
      // user_management) cannot be rewritten through this system_settings route.
      if (RESERVED_SETTING_KEYS.has(String(validated.key || "").trim().toLowerCase())) {
        return res.status(403).json({ error: `Setting "${validated.key}" is managed by its own page and cannot be changed here` });
      }
      const setting = await storage.upsertSetting(validated);
      void syncCloudDocument("settings", `${setting.category}:${setting.key}`, setting, { session: requestSession(req) }).catch(logCloudErr);
      res.json(setting);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: error.issues });
      } else {
        res.status(500).json({ error: "Failed to save setting" });
      }
    }
  });
}
