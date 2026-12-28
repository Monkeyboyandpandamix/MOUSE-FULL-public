// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import { serviceAccountPathError } from "../services/serviceAccountPath";
import type { Express } from "express";
import { storage } from "../storage";
import { existsSync,mkdirSync } from "fs";
import { randomBytes } from "crypto";
import { readFile,writeFile } from "fs/promises";
import path from "path";
import {
appendCloudDocument,
cloudSyncEnabled,getRecentCloudDocs,publishCloudRealtime,
syncCloudDocument
} from "../cloudSync";
import { getFirebaseAdminRtdb,resetFirebaseAdminApp } from "../firebaseAdmin";
import {
type ServerSession
} from "../sessionStore";
import { bearerMatches } from "../redact";
import {
requestSession,hasServerPermission,requirePermission
} from "../routes/middleware";
import { DATA_DIR, CLOUD_RUNTIME_CONFIG_FILE } from "./shared";
import type { RouteDeps } from "./deps";

export function registerCloudRoutes(app: Express, deps: RouteDeps): void {
  const saveCloudRuntimeConfig = async (cfg: Record<string, any>) => {
    mkdirSync(DATA_DIR, { recursive: true });
    await writeFile(CLOUD_RUNTIME_CONFIG_FILE, JSON.stringify(cfg, null, 2), "utf-8");
  };

  const hasOperatorControlPermission = (session: ServerSession | null) => {
    if (!session) return false;
    const role = String(session.role || "").toLowerCase();
    return role === "admin" || role === "operator";
  };

  const hasTelemetryReadPermission = (session: ServerSession | null) => {
    if (!session) return false;
    return hasServerPermission(session, "view_telemetry") || hasOperatorControlPermission(session);
  };

  const hasValidAdminKey = (req: any) => {
    const adminKey = process.env.ADMIN_API_KEY;
    return bearerMatches(req.headers.authorization, adminKey);
  };

  app.post("/api/cloud/media/upload", async (req, res) => {
    try {
      const { fileName, mimeType, data, droneId, sessionId } = req.body ?? {};
      if (!fileName || !data) {
        return res.status(400).json({ success: false, error: "Missing fileName or data" });
      }
      const session = requestSession(req);
      const bytes = Buffer.from(String(data), "base64");
      const result = await deps.ingestMediaToCloudOrBacklog({
        fileName: String(fileName),
        mimeType: String(mimeType || "application/octet-stream"),
        bytes,
        droneId: droneId ? String(droneId) : null,
        sessionId: sessionId ? String(sessionId) : null,
        session,
      });
      res.json({ success: true, ...result });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || String(error) });
    }
  });

  app.post("/api/cloud/media/sync-pending", async (req, res) => {
    try {
      const session = requestSession(req);
      const results = await deps.syncPendingMediaBacklog(session);
      const synced = results.filter((r) => r.synced).length;
      res.json({ success: true, synced, attempted: results.length, results });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || String(error) });
    }
  });

  app.post("/api/cloud/commands/dispatch", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!hasOperatorControlPermission(session)) {
        return res.status(403).json({ success: false, error: "Operator or admin permissions required" });
      }
      if (!cloudSyncEnabled()) {
        return res.status(503).json({ success: false, error: "Cloud sync is not enabled" });
      }

      const droneId = String(req.body?.droneId || "").trim();
      const commandType = String(req.body?.commandType || "").trim().toLowerCase();
      const payload = req.body?.payload && typeof req.body.payload === "object" ? req.body.payload : {};
      const priority = Math.max(0, Math.min(10, Number(req.body?.priority ?? 5)));
      const ttlSec = Math.max(5, Math.min(3600, Number(req.body?.ttlSec ?? 90)));
      if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });
      if (!commandType) return res.status(400).json({ success: false, error: "commandType is required" });
      // S11: the same per-command permission as /api/commands/dispatch (an
      // abort needs arm_disarm, a mode change flight_control), not just the role.
      const needed = deps.commandPermissionForType(commandType);
      if (!hasServerPermission(session, needed)) {
        return res.status(403).json({ success: false, error: `Insufficient permissions for this command: ${needed} required` });
      }

      const commandId = `${Date.now()}-${randomBytes(4).toString("hex")}`;
      const nowIso = new Date().toISOString();
      const command = {
        id: commandId,
        droneId,
        commandType,
        payload,
        priority,
        ttlSec,
        status: "queued",
        queuedAt: nowIso,
        expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString(),
        issuedBy: {
          userId: session!.userId,
          name: session!.name,
          role: session!.role,
        },
      };

      await syncCloudDocument("cloud_commands", commandId, command, { session });
      const rtdb = getFirebaseAdminRtdb();
      if (rtdb) {
        await rtdb.ref(`commands/${droneId}/${commandId}`).set(command);
      }
      await publishCloudRealtime("cloud_command", command, { session });
      deps.pushDebugEvent("success", "cloud.command_dispatch", "Cloud command queued", {
        commandId,
        droneId,
        commandType,
        priority,
      });
      res.json({ success: true, command });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.command_dispatch", "Failed to queue cloud command", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Failed to queue cloud command" });
    }
  });

  app.post("/api/cloud/commands/:id/ack", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!hasOperatorControlPermission(session) && !hasValidAdminKey(req)) {
        return res.status(403).json({ success: false, error: "Operator/admin permissions or admin API key required" });
      }
      if (!cloudSyncEnabled()) {
        return res.status(503).json({ success: false, error: "Cloud sync is not enabled" });
      }

      const commandId = String(req.params.id || "").trim();
      const droneId = String(req.body?.droneId || "").trim();
      const status = String(req.body?.status || "acknowledged").trim().toLowerCase();
      const result = req.body?.result ?? null;
      const allowedStatuses = new Set(["acknowledged", "in_progress", "completed", "failed", "rejected", "expired"]);
      if (!commandId) return res.status(400).json({ success: false, error: "command id is required" });
      if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });
      if (!allowedStatuses.has(status)) return res.status(400).json({ success: false, error: "Invalid status" });

      const ackPayload = {
        status,
        result,
        acknowledgedAt: new Date().toISOString(),
        acknowledgedBy: {
          droneId,
          userId: session?.userId || null,
          name: session?.name || null,
          role: session?.role || null,
        },
      };

      await syncCloudDocument("cloud_commands", commandId, ackPayload, { session });
      const rtdb = getFirebaseAdminRtdb();
      if (rtdb) {
        await rtdb.ref(`commands/${droneId}/${commandId}/ack`).set(ackPayload);
      }
      await publishCloudRealtime("cloud_command_ack", { commandId, droneId, ...ackPayload }, { session });
      deps.pushDebugEvent(status === "failed" || status === "rejected" ? "warn" : "success", "cloud.command_ack", "Cloud command acknowledged", {
        commandId,
        droneId,
        status,
      });
      res.json({ success: true, commandId, droneId, status });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.command_ack", "Failed to acknowledge cloud command", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Failed to acknowledge cloud command" });
    }
  });

  app.get("/api/cloud/commands", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!hasOperatorControlPermission(session)) {
        return res.status(403).json({ success: false, error: "Operator or admin permissions required" });
      }
      const droneId = String(req.query.droneId || "").trim();
      const status = String(req.query.status || "").trim().toLowerCase();
      const limit = Math.max(1, Math.min(500, Number(req.query.limit || 200)));
      const records = await getRecentCloudDocs("cloud_commands", Math.max(limit * 2, 200));
      const filtered = records.filter((r: any) => {
        if (droneId && String(r?.droneId || "") !== droneId) return false;
        if (status && String(r?.status || "").toLowerCase() !== status) return false;
        return true;
      }).slice(0, limit);
      res.json({ success: true, commands: filtered, total: filtered.length });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to fetch cloud commands" });
    }
  });

  app.post("/api/cloud/telemetry/ingest", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!hasOperatorControlPermission(session) && !hasValidAdminKey(req)) {
        return res.status(403).json({ success: false, error: "Operator/admin permissions or admin API key required" });
      }
      if (!cloudSyncEnabled()) {
        return res.status(503).json({ success: false, error: "Cloud sync is not enabled" });
      }
      const droneId = String(req.body?.droneId || "").trim();
      const telemetry = req.body?.telemetry && typeof req.body.telemetry === "object" ? req.body.telemetry : {};
      if (!droneId) return res.status(400).json({ success: false, error: "droneId is required" });

      const capturedAt = new Date().toISOString();
      const telemetryId = `${droneId}-${Date.now()}-${randomBytes(3).toString("hex")}`;
      const payload = { id: telemetryId, droneId, telemetry, capturedAt };
      await appendCloudDocument("drone_telemetry", payload, { session });
      await syncCloudDocument("drone_telemetry_latest", droneId, payload, { session });
      const rtdb = getFirebaseAdminRtdb();
      if (rtdb) {
        await rtdb.ref(`telemetry/${droneId}/latest`).set(payload);
      }
      await publishCloudRealtime("drone_telemetry", payload, { session });
      res.json({ success: true, telemetryId, capturedAt });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.telemetry_ingest", "Failed telemetry ingest", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Failed telemetry ingest" });
    }
  });

  app.get("/api/cloud/telemetry/live", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!hasTelemetryReadPermission(session)) {
        return res.status(403).json({ success: false, error: "Telemetry read permission required" });
      }
      const droneId = String(req.query.droneId || "").trim();
      const limit = Math.max(1, Math.min(300, Number(req.query.limit || 100)));
      const latest = await getRecentCloudDocs("drone_telemetry_latest", 500);
      const history = await getRecentCloudDocs("drone_telemetry", Math.max(limit * 2, 200));
      const latestFiltered = latest.filter((item: any) => !droneId || item?.droneId === droneId);
      const historyFiltered = history.filter((item: any) => !droneId || item?.droneId === droneId).slice(0, limit);
      res.json({
        success: true,
        latest: latestFiltered,
        history: historyFiltered,
      });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error?.message || "Failed to fetch live telemetry" });
    }
  });

  app.get("/api/cloud/config", async (_req, res) => {
    const effective = await deps.getEffectiveCloudConfig();
    const runtimeRaw = deps.sanitizeCloudConfig(await deps.readCloudRuntimeConfig());
    const serviceAccountPathExists = Boolean(effective.serviceAccountPath && existsSync(effective.serviceAccountPath));
    res.json({
      success: true,
      projectId: effective.projectId || "",
      databaseURL: effective.databaseURL || "",
      storageBucket: effective.storageBucket || "",
      apiKey: runtimeRaw.apiKey || "",
      authDomain: runtimeRaw.authDomain || "",
      messagingSenderId: runtimeRaw.messagingSenderId || "",
      appId: runtimeRaw.appId || "",
      measurementId: runtimeRaw.measurementId || "",
      serviceAccountPath: effective.serviceAccountPath || "",
      hasServiceAccountJson: Boolean(effective.serviceAccountJson),
      hasServiceAccountBase64: Boolean(effective.serviceAccountBase64),
      hasServiceAccountPath: serviceAccountPathExists,
      source: effective.source,
    });
  });

  // Public, unauthenticated endpoint exposing only the client-side Firebase Web SDK config
  // (apiKey/authDomain/etc.). These values are public by design — they identify the project
  // to Firebase and are bundled into web apps. Server admin credentials are NEVER returned.
  app.get("/api/cloud/config/public", async (_req, res) => {
    const effective = await deps.getEffectiveCloudConfig();
    const runtimeRaw = deps.sanitizeCloudConfig(await deps.readCloudRuntimeConfig());
    res.json({
      enabled: Boolean(runtimeRaw.apiKey && effective.projectId),
      apiKey: runtimeRaw.apiKey || null,
      authDomain: runtimeRaw.authDomain || null,
      databaseURL: effective.databaseURL || null,
      projectId: effective.projectId || null,
      storageBucket: effective.storageBucket || null,
      messagingSenderId: runtimeRaw.messagingSenderId || null,
      appId: runtimeRaw.appId || null,
      measurementId: runtimeRaw.measurementId || null,
    });
  });

  app.post("/api/cloud/config", async (req, res) => {
    try {
      const body = req.body || {};
      if (body.serviceAccountPath != null && typeof body.serviceAccountPath !== "string") {
        return res.status(400).json({ success: false, error: "serviceAccountPath must be a string" });
      }
      const pathProblem = serviceAccountPathError(String(body.serviceAccountPath ?? "").trim() || null);
      if (pathProblem) {
        return res.status(400).json({ success: false, error: pathProblem });
      }
      const runtimeConfig = deps.sanitizeCloudConfig({
        projectId: body.projectId,
        databaseURL: body.databaseURL,
        storageBucket: body.storageBucket,
        apiKey: body.apiKey,
        authDomain: body.authDomain,
        messagingSenderId: body.messagingSenderId,
        appId: body.appId,
        measurementId: body.measurementId,
        serviceAccountPath: body.serviceAccountPath,
        serviceAccountJson: body.serviceAccountJson,
        serviceAccountBase64: body.serviceAccountBase64,
      });
      await saveCloudRuntimeConfig(runtimeConfig);

      process.env.FIREBASE_PROJECT_ID = runtimeConfig.projectId || "";
      process.env.FIREBASE_DATABASE_URL = runtimeConfig.databaseURL || "";
      process.env.FIREBASE_STORAGE_BUCKET = runtimeConfig.storageBucket || "";
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH = runtimeConfig.serviceAccountPath || "";
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON = runtimeConfig.serviceAccountJson || "";
      process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 = runtimeConfig.serviceAccountBase64 || "";

      await resetFirebaseAdminApp();
      const probe = await deps.runCloudHealthProbe();
      deps.lastCloudHealthProbe = probe;
      deps.lastCloudHealthProbeAt = probe.checkedAt;
      deps.pushDebugEvent(probe.success ? "success" : (probe.degraded ? "warn" : "error"), "cloud.config", "Cloud configuration updated from dashboard", {
        hasProjectId: Boolean(runtimeConfig.projectId),
        hasDatabaseURL: Boolean(runtimeConfig.databaseURL),
        hasStorageBucket: Boolean(runtimeConfig.storageBucket),
        hasServiceAccountPath: Boolean(runtimeConfig.serviceAccountPath),
        hasServiceAccountJson: Boolean(runtimeConfig.serviceAccountJson),
        hasServiceAccountBase64: Boolean(runtimeConfig.serviceAccountBase64),
        probe,
      });

      res.json({
        success: true,
        probe,
      });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.config", "Failed to update cloud configuration", {
        error: error?.message || String(error),
      });
      res.status(500).json({ success: false, error: error?.message || "Failed to update cloud configuration" });
    }
  });

  app.get("/api/cloud/status", async (_req, res) => {
    const effective = await deps.getEffectiveCloudConfig();
    const serviceAccountPathExists = Boolean(effective.serviceAccountPath && existsSync(effective.serviceAccountPath));
    res.json({
      enabled: cloudSyncEnabled(),
      projectId: effective.projectId || null,
      databaseUrl: effective.databaseURL || null,
      storageBucket: effective.storageBucket || null,
      hasServiceAccount: Boolean(
        effective.serviceAccountJson ||
        effective.serviceAccountBase64 ||
        serviceAccountPathExists
      ),
      serviceAccountPathExists,
      source: effective.source,
      lastDebugProbeAt: deps.lastCloudHealthProbeAt,
      lastDebugProbeSuccess: deps.lastCloudHealthProbe?.success ?? null,
    });
  });

  app.post("/api/cloud/test", async (req, res) => {
    try {
      deps.pushDebugEvent("info", "cloud.test", "Cloud connectivity test requested");
      const probe = await deps.runCloudHealthProbe();
      deps.lastCloudHealthProbe = probe;
      deps.lastCloudHealthProbeAt = probe.checkedAt;
      deps.pushDebugEvent(probe.success ? "success" : (probe.degraded ? "warn" : "error"), "cloud.test", "Cloud connectivity test completed", probe);
      res.json({
        success: probe.success,
        firestore: probe.firestore.ok,
        realtimeDatabase: probe.realtimeDatabase.ok,
        storage: probe.storage.ok,
        projectId: process.env.FIREBASE_PROJECT_ID,
        error: probe.error,
        probe,
      });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.test", "Cloud connectivity test failed", {
        error: error?.message || "Firebase connection test failed",
      });
      res.json({ success: false, error: error?.message || "Firebase connection test failed" });
    }
  });

  app.post("/api/cloud/sync-all", async (req, res) => {
    try {
      if (!cloudSyncEnabled()) {
        deps.pushDebugEvent("warn", "cloud.sync_all", "Full cloud sync rejected: Firebase not configured");
        return res.json({ success: false, error: "Firebase is not configured" });
      }
      const session = requestSession(req);
      deps.pushDebugEvent("info", "cloud.sync_all", "Full cloud sync requested", {
        actor: session?.name || session?.userId || "unknown",
      });
      const synced: string[] = [];
      const fs = await import("fs");
      const dataDir = DATA_DIR;

      const syncJsonFile = async (filename: string, collection: string, idField = "id") => {
        const filepath = path.join(dataDir, filename);
        if (!fs.existsSync(filepath)) return 0;
        try {
          const items = JSON.parse(await readFile(filepath, "utf-8"));
          if (!Array.isArray(items)) return 0;
          for (const item of items) {
            const docId = item[idField] || `${collection}-${items.indexOf(item)}`;
            await syncCloudDocument(collection, String(docId), item, { session });
          }
          return items.length;
        } catch { return 0; }
      };

      await syncJsonFile("settings.json", "settings", "key");
      synced.push("settings");
      await syncJsonFile("missions.json", "missions");
      synced.push("missions");
      await syncJsonFile("waypoints.json", "waypoints");
      synced.push("waypoints");
      await syncJsonFile("drones.json", "drones");
      synced.push("drones");
      await syncJsonFile("flight_logs.json", "flight_logs");
      synced.push("flight_logs");

      const syncedAt = new Date().toISOString();
      deps.pushDebugEvent("success", "cloud.sync_all", "Full cloud sync completed", {
        synced,
        syncedAt,
      });
      res.json({ success: true, synced, syncedAt });
    } catch (error: any) {
      deps.pushDebugEvent("error", "cloud.sync_all", "Full cloud sync failed", {
        error: error?.message || "Full sync failed",
      });
      res.json({ success: false, error: error?.message || "Full sync failed" });
    }
  });

  app.get("/api/cloud/awareness", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!session) {
        return res.status(401).json({ error: "Authentication required" });
      }

      const [drones, locations, activeSessions, telemetry, sensorData, media, missions, messages] = await Promise.all([
        getRecentCloudDocs("drones", 200),
        getRecentCloudDocs("drone_locations", 500),
        getRecentCloudDocs("flight_sessions", 200),
        getRecentCloudDocs("flight_logs", 1000),
        getRecentCloudDocs("sensor_data", 500),
        getRecentCloudDocs("media_assets", 500),
        getRecentCloudDocs("missions", 200),
        getRecentCloudDocs("messages", 400),
      ]);

      const isAdmin = session.role === "admin";
      const filteredMessages = messages.filter((m: any) => {
        const visibility = m?.__meta?.visibility || "shared";
        if (isAdmin) return true;
        if (visibility === "shared") return true;
        if (visibility === "admin") return false;
        if (visibility === "dm") {
          const recipients = Array.isArray(m?.recipients)
            ? m.recipients
                .filter((entry: any) => entry?.type === "user")
                .map((entry: any) => String(entry.id || "").trim())
                .filter(Boolean)
            : [];
          return m.senderId === session.userId || m.recipientId === session.userId || recipients.includes(session.userId);
        }
        return true;
      });

      res.json({
        drones,
        droneLocations: locations,
        flightSessions: activeSessions,
        telemetry,
        sensorData,
        mediaAssets: media,
        missions,
        messages: filteredMessages,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch cloud awareness data" });
    }
  });

  app.get("/api/cloud/admin-dashboard", async (req, res) => {
    try {
      const session = requestSession(req);
      if (!session || session.role !== "admin") {
        return res.status(403).json({ error: "Admin access required" });
      }

      const [operatorActions, messages, flightSessions, flightLogs, drones, diagnostics, mediaAssets, missions] = await Promise.all([
        getRecentCloudDocs("operator_actions", 1000),
        getRecentCloudDocs("messages", 1000),
        getRecentCloudDocs("flight_sessions", 500),
        getRecentCloudDocs("flight_logs", 2000),
        getRecentCloudDocs("drones", 500),
        getRecentCloudDocs("motor_telemetry", 1000),
        getRecentCloudDocs("media_assets", 1000),
        getRecentCloudDocs("missions", 500),
      ]);

      res.json({
        operatorActions,
        messages,
        flightSessions,
        flightLogs,
        drones,
        diagnostics,
        mediaAssets,
        missions,
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch admin cloud dashboard data" });
    }
  });

  // Trigger Google sync manually
  app.post("/api/sync/google", requirePermission("system_settings"), async (req, res) => {
    try {
      await storage.syncToGoogle();
      res.json({ success: true, message: "Sync initiated" });
    } catch (error: any) {
      res.status(500).json({ error: "Failed to sync", message: error.message });
    }
  });
}
