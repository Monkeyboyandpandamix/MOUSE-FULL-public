import { ttsInvocations } from "./services/ttsCommand";
import { isInsideMediaStaging } from "./services/mediaStaging";
import { takeoffAltitudeError } from "./services/takeoffLimits";
import type { Express } from "express";
import { type Server, type IncomingMessage } from "http";
import { storage } from "./storage";
import { WebSocketServer,WebSocket } from "ws";
import { safeSpawn as spawn } from "./bridge";
import { BridgeVehicleAdapter, getVehicleAdapter, setVehicleAdapter, type VehicleAction } from "./hal";
import { getParamVia, requireDisarmedVia, setParamVia, vehicleCommandVia } from "./hal/vehicleCalls";
import { connectionFromArgs,preemptManualControl,trackManualOneShot } from "./services/manualPreemption";
import { buildBacktraceMission } from "./services/backtrace";
import { existsSync,mkdirSync } from "fs";
import { randomBytes } from "crypto";
import { readFile,writeFile,readdir,stat,unlink } from "fs/promises";
import path from "path";
import os from "os";
import {
findAccountsWithKnownWeakPasswords
} from "./authStore";
import { type CommandExecutionResult } from "./commandService";
import {
cloudSyncEnabled,logCloudErr,
publishCloudRealtime,
syncCloudDocument,
uploadCloudStorageObject
} from "./cloudSync";
import { startCloudRetryQueue } from "./cloudRetryQueue";
import { getFirebaseAdminDb,getFirebaseAdminRtdb,getFirebaseAdminStorage } from "./firebaseAdmin";
import {
getSession,onSessionsChanged,
SESSION_REVALIDATE_MS,
type ServerSession
} from "./sessionStore";
import { HARDCODED_FIREBASE_PROJECT } from "@shared/hardcodedFirebaseConfig";
import { type PermissionId } from "@shared/permissions";
import { PARAM_NAME_RE, paramReadbackMatches } from "@shared/terminalCommands";
import {
startTelemetryStream,stopAllTelemetryStreams,parseTelemetryStreamsEnv,telemetryStreamStatus
} from "./services/telemetryStream.js";
import {
setAppConfigBroadcast,
startRtdbAppConfigListener
} from "./services/appConfigService.js";
import { registerDebugRoutes } from "./routes/debug";
import {
hasServerPermission,
requireAuth,
requirePermission,
apiPermissionForRequest,
normalizeApiPath,
PUBLIC_API_PATHS
} from "./routes/middleware";
import {
  AudioBridgeSession,
  CLOUD_RUNTIME_CONFIG_FILE,
  DATA_DIR,
  MEDIA_STAGING_DIR,
  PYTHON_EXEC,
  SCRIPTS_DIR,
  loadRuntimeState,
  persistRuntimeState,
  runtimeProcs,
  requirePermissionForWrites,
  stopAllMissionRunProgressMonitors,
  getMissionRun,
  getWsBroadcast,
  setWsBroadcast,
  type ClientInfo,
  type DebugEventLevel,
  type DebugEvent,
} from "./routes/shared";
import type { RouteDeps } from "./routes/deps";
import { checkCommandLease, isVehicleWrite, requestTargets, takeLease } from "./commandLease";
import { registerMavlinkControlRoutes } from "./routes/mavlinkControl";
import { registerMavlinkMissionRoutes } from "./routes/mavlinkMission";
import { registerMavlinkConfigRoutes } from "./routes/mavlinkConfig";
import { registerMavlinkLinkRoutes } from "./routes/mavlinkLinks";
import { registerAuthRoutes } from "./routes/auth";
import { registerOperatorRoutes } from "./routes/operator";
import { registerServoRoutes } from "./routes/servo";
import { registerDebugEventRoutes } from "./routes/debugEvents";
import { registerAirspaceRoutes } from "./routes/airspace";
import { registerLostLinkRoutes } from "./routes/lostLink";
import { registerLinkShareRoutes } from "./routes/linkShare";
import { registerMavlinkSigningRoutes, signingStoreStartupNote } from "./routes/mavlinkSigning";
import { shareSourceOf } from "./linkShareRegistry";
import { startLinkSharesFromEnv, stopAllLinkShares } from "./services/linkShare";
import { registerMediaRoutes } from "./routes/media";
import { registerBacklogRoutes } from "./routes/backlog";
import { registerMessageRoutes } from "./routes/messages";
import { registerGoogleRoutes } from "./routes/google";
import { registerDroneRoutes } from "./routes/drones";
import { registerGeofenceRoutes } from "./routes/geofences";
import { registerFlightSessionRoutes } from "./routes/flightSessions";
import { registerOperationsRoutes } from "./routes/operations";
import { registerAdminRoutes } from "./routes/admin";
import { registerMissionRoutes } from "./routes/missions";
import { registerCloudRoutes } from "./routes/cloud";
import { registerCameraSettingsRoutes } from "./routes/cameraSettings";
import { registerTelemetryDataRoutes } from "./routes/telemetryData";
import { registerAppConfigRoutes } from "./routes/appConfig";
import { registerPluginRoutes } from "./routes/plugins";
import { registerFirmwareRoutes } from "./routes/firmware";
import { registerTerminalCommandRoutes } from "./routes/terminalCommands";
import { registerAutomationRoutes } from "./routes/automation";
import { registerCommandRoutes } from "./routes/commands";
import { registerStabilizationRoutes } from "./routes/stabilization";
import { registerGpsDeniedRoutes } from "./routes/gpsDenied";
import { registerMappingRoutes } from "./routes/mapping";
import { registerAudioRoutes } from "./routes/audio";
import { registerFollowRoutes } from "./routes/follow";
import { registerMotorAutoLandRoutes } from "./routes/motorAutoLand";
import { motorAutoLandLeaseTarget, clearAllMotorAutoLand } from "./services/motorAutoLand";
import { registerRemoteLinkRoutes } from "./routes/remoteLink";
import { REMOTE_LINK_WS_PATH, handleRemoteLinkUpgrade, routeUpgrades } from "./remoteLink";
import { stopAllFollow } from "./services/followService";
import { onShutdown } from "./shutdown";
export { getWsBroadcast, setWsBroadcast };

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  // <route-deps> generated by script/extract-routes.ts
  const routeDeps: RouteDeps = {
    get audioBridgeSessions() { return audioBridgeSessions; },
    get broadcast() { return broadcast; },
    get clients() { return clients; },
    get commandPermissionForType() { return commandPermissionForType; },
    get debugEvents() { return debugEvents; },
    get executeUnifiedCommand() { return executeUnifiedCommand; },
    get getEffectiveCloudConfig() { return getEffectiveCloudConfig; },
    get ingestMediaToCloudOrBacklog() { return ingestMediaToCloudOrBacklog; },
    get queueLocalMedia() { return queueLocalMedia; },
    get lastApiError() { return lastApiError; },
    set lastApiError(v) { lastApiError = v; },
    get lastCloudHealthProbe() { return lastCloudHealthProbe; },
    set lastCloudHealthProbe(v) { lastCloudHealthProbe = v; },
    get lastCloudHealthProbeAt() { return lastCloudHealthProbeAt; },
    set lastCloudHealthProbeAt(v) { lastCloudHealthProbeAt = v; },
    get lastSlowApi() { return lastSlowApi; },
    set lastSlowApi(v) { lastSlowApi = v; },
    get pushDebugEvent() { return pushDebugEvent; },
    get readCloudRuntimeConfig() { return readCloudRuntimeConfig; },
    get resolveAudioDevices() { return resolveAudioDevices; },
    get runCloudHealthProbe() { return runCloudHealthProbe; },
    get runLocalTts() { return runLocalTts; },
    get runMavlinkParamBridge() { return runMavlinkParamBridge; },
    get runMavlinkVehicleControl() { return runMavlinkVehicleControl; },
    get runMissionDownloadBridge() { return runMissionDownloadBridge; },
    get runMissionUploadBridge() { return runMissionUploadBridge; },
    get sanitizeCloudConfig() { return sanitizeCloudConfig; },
    get syncPendingMediaBacklog() { return syncPendingMediaBacklog; },
  };
  // </route-deps>
  await loadRuntimeState();
  startCloudRetryQueue();

  // Runs in the background: it hashes each known default password against each
  // account, which must not delay the server answering its health check.
  findAccountsWithKnownWeakPasswords()
    .then((weak) => {
      if (weak.length > 0) {
        console.error(
          `[auth] SECURITY: ${weak.length} enabled account(s) use a well-known default password (${weak.join(", ")}). ` +
            "Reset them via Admin > Users before exposing this server to any network.",
        );
      }
    })
    .catch((err: any) => {
      console.warn("[auth] default-password audit failed:", err?.message);
    });

  // Vehicle links a route reaches without naming them in the request.
  const indirectLeaseTargets = (rawPath: string): string[] => {
    const run = rawPath.match(/^\/api\/missions\/runs\/([^/]+)\/(?:stop|complete)\/?$/i);
    if (run) {
      const conn = getMissionRun(decodeURIComponent(run[1]))?.connectionString;
      return conn ? [conn] : [];
    }
    // The auto-LAND cancel names a drone; its lease is on that drone's command link.
    const autoland = rawPath.match(/^\/api\/motor-autoland\/([^/]+)\/cancel\/?$/i);
    if (autoland) {
      const conn = motorAutoLandLeaseTarget(decodeURIComponent(autoland[1]));
      return conn ? [conn] : [];
    }
    const stream = rawPath.match(/^\/api\/telemetry\/streams\/([^/]+)\/?$/i);
    if (stream) {
      const id = decodeURIComponent(stream[1]);
      const conn = telemetryStreamStatus().find((s) => s.droneId === id)?.connectionString;
      return conn ? [conn] : [];
    }
    return [];
  };

  app.use("/api", (req: any, res: any, next: any) => {
    const apiPath = normalizeApiPath(`${req.baseUrl || ""}${req.path || ""}`);
    if (PUBLIC_API_PATHS.has(apiPath)) {
      return next();
    }

    const token = req?.headers?.["x-session-token"];
    const normalizedToken = typeof token === "string" ? token : Array.isArray(token) ? token[0] : undefined;

    getSession(normalizedToken)
      .then((session) => {
        if (!session) {
          res.status(401).json({ success: false, error: "Authentication required" });
          return;
        }

        req.serverSession = session;
        const requiredPermission = apiPermissionForRequest(apiPath, req.method, req.body);
        if (requiredPermission && !hasServerPermission(session, requiredPermission)) {
          res.status(403).json({
            success: false,
            error: `Insufficient permissions: ${requiredPermission} required`,
          });
          return;
        }

        // LEASE-SCOPE: one user flies a drone at a time, whichever route they use.
        if (isVehicleWrite(apiPath, req.method, req.body)) {
          // A link-share port is the same drone as the link behind it (RI-S5b): one lease for both.
          const targets = Array.from(
            new Set(
              [...requestTargets(apiPath, req.body, req.query), ...indirectLeaseTargets(`${req.baseUrl || ""}${req.path || ""}`)].map(
                (t) => shareSourceOf(t) ?? t,
              ),
            ),
          );
          const user = {
            userId: session.userId,
            name: session.name,
            canOverride: hasServerPermission(session, "emergency_override"),
          };
          const decision = checkCommandLease(apiPath, req.body, targets, user);
          if (!decision.ok) {
            res.status(decision.status).json(decision.body);
            return;
          }
          for (const o of decision.override) {
            pushDebugEvent("warn", "command.lease_override", "Emergency override of another user's command lease", {
              path: apiPath,
              connectionString: o.connectionString,
              from: o.from,
              to: session.name || session.userId,
            });
          }
          if (decision.acquire && targets.length) {
            // Take the lease only when the route succeeded (dispatch answers 200
            // with success:false when the vehicle refused).
            const json = res.json.bind(res);
            res.json = (payload: any) => {
              if (res.statusCode < 400 && payload?.success !== false) takeLease(targets, user);
              return json(payload);
            };
          }
        }

        next();
      })
      .catch((err) => next(err));
  });

  // DataFlash 48-hour cleanup: remove GROUND-STATION copies only.
  // These are .bin files downloaded from the FC for post-flight analysis. The flight controller
  // (Pixhawk/ArduPilot) keeps its own DataFlash logs on the FC's SD card — we never touch those.
  // This cleanup does NOT affect: flight_logs, sensor_data, telemetry, or any data used by
  // GPS-denied navigation, dead reckoning, or return-to-home. The drone's local onboard storage
  // (FC SD card) is entirely independent and retains all flight data for GPS-denied operation.
  const DATAFLASH_AGE_MS = 48 * 60 * 60 * 1000;
  const dataflashLogsDir = path.join(DATA_DIR, "dataflash");
  const runDataflashCleanup = async () => {
    try {
      if (!existsSync(dataflashLogsDir)) return;
      const files = await readdir(dataflashLogsDir);
      const cutoff = Date.now() - DATAFLASH_AGE_MS;
      let removed = 0;
      for (const name of files) {
        if (!name.endsWith(".bin")) continue;
        const fp = path.join(dataflashLogsDir, name);
        try {
          const s = await stat(fp);
          if (s.mtimeMs < cutoff) {
            await unlink(fp);
            removed++;
          }
        } catch {
          // skip unreadable or missing files
        }
      }
      if (removed > 0) console.log(`[dataflash-cleanup] removed ${removed} log(s) older than 48h`);
    } catch (err) {
      console.warn("[dataflash-cleanup]", (err as any)?.message || err);
    }
  };
  setInterval(() => void runDataflashCleanup(), 60 * 60 * 1000);
  void runDataflashCleanup();

  // WebSocket server for real-time telemetry streaming
  // One upgrade listener routes /ws here and the drones' remote link (REMOTE-LINK-1) to its own handler.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  routeUpgrades(httpServer, {
    "/ws": (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req)),
    [REMOTE_LINK_WS_PATH]: handleRemoteLinkUpgrade,
  });
  
  // Track clients with their user IDs for DM privacy
  const clients = new Map<WebSocket, ClientInfo>();

  // RI-R2: authenticated sockets are rechecked against the session store, so a
  // logout, revocation or role change (on this or another instance) ends or
  // downgrades the live connection instead of lasting until the socket closes.
  let wsRecheckRunning = false;
  const recheckWebSocketSessions = async () => {
    if (wsRecheckRunning) return;
    wsRecheckRunning = true;
    try {
      for (const info of Array.from(clients.values())) {
        if (!info.authenticated || !info.sessionToken) continue;
        const current = await getSession(info.sessionToken).catch(() => info.session);
        if (!current) {
          info.authenticated = false;
          info.session = null;
          info.userId = null;
          try {
            info.ws.send(JSON.stringify({ type: "auth_revoked", data: { error: "Session ended" } }));
          } catch {}
          info.ws.close(1008, "Session ended");
          continue;
        }
        if (info.session && (current.role !== info.session.role || current.name !== info.session.name)) {
          info.session = current;
          try {
            info.ws.send(JSON.stringify({ type: "auth_ok", data: { userId: current.userId, role: current.role, name: current.name } }));
          } catch {}
        }
      }
    } finally {
      wsRecheckRunning = false;
    }
  };
  const wsRecheckTimer = setInterval(() => void recheckWebSocketSessions(), SESSION_REVALIDATE_MS);
  wsRecheckTimer.unref();
  onSessionsChanged(() => void recheckWebSocketSessions());

  const wsEventPermission = (type: string): PermissionId | null => {
    const normalized = String(type || "").trim().toLowerCase();
    if (!normalized) return null;
    if (normalized.startsWith("debug")) return "system_settings";
    if (
      normalized === "telemetry" ||
      normalized === "telemetry_recorded" ||
      normalized === "sensor_data" ||
      normalized === "motor_telemetry" ||
      normalized === "adsb" ||
      normalized === "adsb_update" ||
      normalized === "drone_telemetry" ||
      normalized === "cloud_telemetry"
    ) {
      return "view_telemetry";
    }
    if (
      normalized.includes("airspace") ||
      normalized.includes("map") ||
      normalized.includes("mission_execution") ||
      normalized === "mission_updated"
    ) {
      return "view_map";
    }
    if (normalized.startsWith("audio_")) return "broadcast_audio";
    // Same gate as their HTTP routes: camera settings can carry a stream URL
    // with the camera's credentials, and plate captures carry the plate image.
    if (
      normalized === "camera_settings" ||
      normalized.startsWith("camera_settings") ||
      normalized.startsWith("license_plate") ||
      normalized.startsWith("media_")
    ) {
      return "camera_control";
    }
    return null;
  };

  const canReceiveWsEvent = (clientInfo: ClientInfo, type: string) => {
    if (!clientInfo.authenticated || !clientInfo.session) return false;
    const requiredPermission = wsEventPermission(type);
    if (!requiredPermission) return true;
    return hasServerPermission(clientInfo.session, requiredPermission);
  };

  const debugEvents: DebugEvent[] = [];
  const DEBUG_EVENT_LIMIT = 800;
  let lastCloudHealthProbe: any = null;
  let lastCloudHealthProbeAt: string | null = null;
  let lastApiError: { at: string; method: string; path: string; status: number } | null = null;
  let lastSlowApi: { at: string; method: string; path: string; durationMs: number } | null = null;

  const pushDebugEvent = (
    level: DebugEventLevel,
    source: string,
    message: string,
    details?: any,
  ) => {
    const event: DebugEvent = {
      id: randomBytes(8).toString("hex"),
      timestamp: new Date().toISOString(),
      level,
      source,
      message,
      details: details ?? null,
    };
    debugEvents.push(event);
    if (debugEvents.length > DEBUG_EVENT_LIMIT) {
      debugEvents.splice(0, debugEvents.length - DEBUG_EVENT_LIMIT);
    }

    const payload = JSON.stringify({ type: "debug_event", data: event });
    clients.forEach((clientInfo) => {
      if (clientInfo.ws.readyState === WebSocket.OPEN && canReceiveWsEvent(clientInfo, "debug_event")) {
        clientInfo.ws.send(payload);
      }
    });
  };

  const runCloudHealthProbe = async () => {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const configured = Boolean(cloudSyncEnabled() && getFirebaseAdminDb());
    const result = {
      checkedAt,
      configured,
      success: false,
      degraded: false,
      totalLatencyMs: 0,
      firestore: { ok: false, latencyMs: null as number | null, error: null as string | null },
      realtimeDatabase: { ok: false, latencyMs: null as number | null, error: null as string | null },
      storage: { ok: false, latencyMs: null as number | null, error: null as string | null },
      error: null as string | null,
    };

    if (!configured) {
      result.error = "Firebase is not configured. Set FIREBASE_PROJECT_ID and service account credentials.";
      result.totalLatencyMs = Date.now() - startedAt;
      return result;
    }

    const rtdb = getFirebaseAdminRtdb();
    const storageAdmin = getFirebaseAdminStorage();
    if (!rtdb) {
      result.realtimeDatabase.error = "Realtime Database not configured";
    }
    if (!storageAdmin) {
      result.storage.error = "Cloud Storage not configured";
    }

    const probeId = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    try {
      const t0 = Date.now();
      await syncCloudDocument("_debug_health", "latest", { probeId, checkedAt, source: "debug/system" });
      result.firestore.ok = true;
      result.firestore.latencyMs = Date.now() - t0;
    } catch (error: any) {
      result.firestore.error = error?.message || String(error);
    }

    if (rtdb) {
      try {
        const t0 = Date.now();
        await rtdb.ref("_debug/health/last").set({ probeId, checkedAt, source: "debug/system" });
        result.realtimeDatabase.ok = true;
        result.realtimeDatabase.latencyMs = Date.now() - t0;
      } catch (error: any) {
        result.realtimeDatabase.error = error?.message || String(error);
      }
    }

    if (storageAdmin) {
      try {
        const t0 = Date.now();
        const uploaded = await uploadCloudStorageObject(
          "_debug/health-probe.txt",
          Buffer.from(`probe=${probeId};checkedAt=${checkedAt}`),
          "text/plain",
        );
        if (uploaded.ok) {
          result.storage.ok = true;
          result.storage.latencyMs = Date.now() - t0;
        } else {
          result.storage.error = uploaded.error || "Cloud Storage upload failed";
        }
      } catch (error: any) {
        result.storage.error = error?.message || String(error);
      }
    }

    result.success = result.firestore.ok && result.realtimeDatabase.ok && result.storage.ok;
    result.degraded = !result.success && (result.firestore.ok || result.realtimeDatabase.ok || result.storage.ok);
    result.totalLatencyMs = Date.now() - startedAt;
    if (!result.success && !result.error) {
      result.error = "One or more cloud services failed health checks";
    }
    return result;
  };

  const readCloudRuntimeConfig = async (): Promise<Record<string, any>> => {
    try {
      if (!existsSync(CLOUD_RUNTIME_CONFIG_FILE)) return {};
      const raw = await readFile(CLOUD_RUNTIME_CONFIG_FILE, "utf-8");
      const parsed = JSON.parse(raw || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  };

  const sanitizeCloudConfig = (cfg: Record<string, any>) => ({
    projectId: String(cfg.projectId || "").trim() || null,
    databaseURL: String(cfg.databaseURL || "").trim() || null,
    storageBucket: String(cfg.storageBucket || "").trim() || null,
    // Public client SDK config (safe to expose to the browser).
    apiKey: String(cfg.apiKey || "").trim() || null,
    authDomain: String(cfg.authDomain || "").trim() || null,
    messagingSenderId: String(cfg.messagingSenderId || "").trim() || null,
    appId: String(cfg.appId || "").trim() || null,
    measurementId: String(cfg.measurementId || "").trim() || null,
    // Server-side admin credentials (never returned by /public endpoints).
    serviceAccountPath: String(cfg.serviceAccountPath || "").trim() || null,
    serviceAccountJson: String(cfg.serviceAccountJson || "").trim() || null,
    serviceAccountBase64: String(cfg.serviceAccountBase64 || "").trim() || null,
  });

  const getEffectiveCloudConfig = async () => {
    const runtime = sanitizeCloudConfig(await readCloudRuntimeConfig());
    const runningInCloud =
      Boolean(process.env.K_SERVICE) ||
      Boolean(process.env.GOOGLE_CLOUD_PROJECT) ||
      String(process.env.PORT || "") === "8080";
    const hardcoded = {
      projectId: HARDCODED_FIREBASE_PROJECT.projectId || null,
      databaseURL: HARDCODED_FIREBASE_PROJECT.databaseURL || null,
      storageBucket: HARDCODED_FIREBASE_PROJECT.storageBucket || null,
      serviceAccountPath: runningInCloud ? null : (HARDCODED_FIREBASE_PROJECT.serviceAccountPath || null),
      serviceAccountJson: null,
      serviceAccountBase64: null,
    };
    const env = {
      projectId: process.env.FIREBASE_PROJECT_ID || null,
      databaseURL: process.env.FIREBASE_DATABASE_URL || null,
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET || null,
      serviceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || null,
      serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || null,
      serviceAccountBase64: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || null,
    };
    return {
      projectId: env.projectId || runtime.projectId || hardcoded.projectId,
      databaseURL: env.databaseURL || runtime.databaseURL || hardcoded.databaseURL,
      storageBucket: env.storageBucket || runtime.storageBucket || hardcoded.storageBucket,
      serviceAccountPath: env.serviceAccountPath || runtime.serviceAccountPath || hardcoded.serviceAccountPath,
      serviceAccountJson: env.serviceAccountJson || runtime.serviceAccountJson || hardcoded.serviceAccountJson,
      serviceAccountBase64: env.serviceAccountBase64 || runtime.serviceAccountBase64 || hardcoded.serviceAccountBase64,
      source: {
        projectId: env.projectId ? "env" : runtime.projectId ? "runtime" : hardcoded.projectId ? "hardcoded" : "unset",
        databaseURL: env.databaseURL ? "env" : runtime.databaseURL ? "runtime" : hardcoded.databaseURL ? "hardcoded" : "unset",
        storageBucket: env.storageBucket ? "env" : runtime.storageBucket ? "runtime" : hardcoded.storageBucket ? "hardcoded" : "unset",
        serviceAccount: env.serviceAccountJson || env.serviceAccountBase64 || env.serviceAccountPath
          ? "env"
          : runtime.serviceAccountJson || runtime.serviceAccountBase64 || runtime.serviceAccountPath
            ? "runtime"
            : hardcoded.serviceAccountPath
              ? "hardcoded"
              : "unset",
      },
    };
  };
  registerCloudRoutes(app, routeDeps);

  const commandPermissionForType = (type: string): PermissionId => {
    const normalized = String(type || "").trim().toLowerCase();
    // Same rule as the API middleware and /api/mavlink/vehicle/action (PROD-PERM):
    // arming, disarming, rebooting and the emergency abort need arm_disarm.
    if (normalized === "arm" || normalized === "disarm" || normalized === "reboot" || normalized === "abort") return "arm_disarm";
    if (normalized === "terminal" || normalized === "terminal_command" || normalized === "run_terminal") return "run_terminal";
    return "flight_control";
  };
  
  // PROD-WS: a socket that stops answering pings (sleeping laptop, dropped
  // Wi-Fi, half-open TCP) is dropped instead of being written to forever.
  const WS_PING_INTERVAL_MS = Math.max(1000, Number(process.env.MOUSE_WS_PING_MS) || 30_000);
  // Sockets that have not authenticated yet, per remote address. Each lives at
  // most 8 s, so this only stops one address opening thousands at once.
  const WS_MAX_PENDING_PER_ADDRESS = 20;
  const WS_MAX_CLIENTS = 1000;
  const wsHeartbeatTimer = setInterval(() => {
    for (const info of Array.from(clients.values())) {
      if (info.isAlive === false) {
        info.ws.terminate();
        continue;
      }
      info.isAlive = false;
      try {
        info.ws.ping();
      } catch {}
    }
  }, WS_PING_INTERVAL_MS);
  wsHeartbeatTimer.unref();
  wss.on("close", () => clearInterval(wsHeartbeatTimer));
  httpServer.once("close", () => clearInterval(wsHeartbeatTimer));

  wss.on("connection", (ws, req?: IncomingMessage) => {
    const address = String(req?.socket?.remoteAddress || "unknown");
    // WS-ERR: ws reports a bad or oversized frame (over maxPayload) as an 'error'
    // event on the socket and closes it (1009/1002). Without a listener that
    // event was an uncaught exception that stopped the whole server.
    ws.on("error", (err: Error) => {
      console.warn(`[ws] client socket error (${address}): ${err?.message || err}`);
    });
    const pendingFromAddress = Array.from(clients.values()).filter((c) => !c.authenticated && c.address === address).length;
    if (clients.size >= WS_MAX_CLIENTS || pendingFromAddress >= WS_MAX_PENDING_PER_ADDRESS) {
      ws.close(1013, "Too many connections");
      return;
    }
    // Deny-by-default: clients must complete auth handshake before receiving protected events.
    const clientInfo: ClientInfo = { ws, userId: null, session: null, authenticated: false, authDeadlineTimer: null, isAlive: true, address };
    clients.set(ws, clientInfo);
    ws.on("pong", () => {
      clientInfo.isAlive = true;
    });
    console.log("WebSocket client connected");

    clientInfo.authDeadlineTimer = setTimeout(() => {
      if (!clientInfo.authenticated && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "auth_required", data: { error: "Authentication required" } }));
        } catch {}
        ws.close(1008, "Authentication required");
      }
    }, 8000);
    
    // Handle incoming messages to register user ID
    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === "auth" && msg.sessionToken) {
          // Validate token against shared session store (Firestore/file) for multi-instance support
          getSession(msg.sessionToken)
            .then((session) => {
              if (!session) {
                console.log("WebSocket auth failed: invalid or expired session token");
                ws.send(JSON.stringify({ type: "auth_failed", data: { error: "Invalid or expired session token" } }));
                return;
              }
              clientInfo.userId = session.userId;
              clientInfo.session = session;
              clientInfo.sessionToken = String(msg.sessionToken);
              clientInfo.authenticated = true;
              if (clientInfo.authDeadlineTimer) {
                clearTimeout(clientInfo.authDeadlineTimer);
                clientInfo.authDeadlineTimer = null;
              }
              ws.send(JSON.stringify({
                type: "auth_ok",
                data: { userId: session.userId, role: session.role, name: session.name },
              }));
              console.log(`WebSocket client authenticated as user: ${session.userId} (${session.name})`);
            })
            .catch((err) => {
              console.warn("WebSocket auth error:", err);
              ws.send(JSON.stringify({ type: "auth_failed", data: { error: "Session validation failed" } }));
            });
          return;
        }

        if (!clientInfo.authenticated) {
          ws.send(JSON.stringify({ type: "auth_required", data: { error: "Authenticate before sending commands" } }));
          return;
        }
      } catch (e) {
        // Ignore parse errors
      }
    });
    
    ws.on("close", () => {
      if (clientInfo.authDeadlineTimer) {
        clearTimeout(clientInfo.authDeadlineTimer);
        clientInfo.authDeadlineTimer = null;
      }
      clients.delete(ws);
      console.log("WebSocket client disconnected");
    });
  });
  
  // S5: every broadcast was also written to the Firebase RTDB as a new node,
  // including telemetry at several messages a second per drone and raw audio
  // chunks, and nothing removes those nodes. Streams are mirrored at most once
  // a second per channel and drone; raw audio is never mirrored.
  const CLOUD_NEVER_MIRROR = new Set(["audio_chunk"]);
  const CLOUD_RATE_LIMITED = new Set([
    "telemetry",
    "motor_telemetry",
    "sensor_data",
    "drone_location",
    "follow_status",
    "stabilization_supervisor_status",
  ]);
  const CLOUD_MIRROR_INTERVAL_MS = 1000;
  const lastCloudMirror = new Map<string, number>();
  const shouldMirrorToCloud = (type: string, data: any): boolean => {
    if (CLOUD_NEVER_MIRROR.has(type)) return false;
    if (!CLOUD_RATE_LIMITED.has(type)) return true;
    const key = `${type}:${String(data?.droneId ?? data?.drone_id ?? "")}`;
    const now = Date.now();
    if (now - (lastCloudMirror.get(key) ?? 0) < CLOUD_MIRROR_INTERVAL_MS) return false;
    lastCloudMirror.set(key, now);
    if (lastCloudMirror.size > 5000) lastCloudMirror.clear();
    return true;
  };

  // Broadcast function for real-time data (non-DM messages)
  const broadcast = (type: string, data: any) => {
    const message = JSON.stringify({ type, data });
    clients.forEach((clientInfo) => {
      if (clientInfo.ws.readyState === WebSocket.OPEN && canReceiveWsEvent(clientInfo, type)) {
        clientInfo.ws.send(message);
      }
    });
    if (shouldMirrorToCloud(type, data)) void publishCloudRealtime(type, data).catch(logCloudErr);
  };
  // Expose to module-level helpers (mission run writes, geofence enforcer,
  // autonomous decisions) so they can broadcast without a closure handle.
  setWsBroadcast(broadcast);
  // Wire the unified app-config service so writes propagate via WS.
  setAppConfigBroadcast(broadcast);
  // Subscribe to RTDB so changes pushed by other instances or external admin
  // tooling fan out to this instance's WS clients.
  startRtdbAppConfigListener();
  registerMessageRoutes(app, routeDeps);

  const storeMediaLocally = async (fileName: string, bytes: Buffer) => {
    mkdirSync(MEDIA_STAGING_DIR, { recursive: true });
    const safeName = `${Date.now()}-${fileName.replace(/[^\w.\-]+/g, "_")}`;
    const localPath = path.join(MEDIA_STAGING_DIR, safeName);
    await writeFile(localPath, bytes);
    return localPath;
  };

  const ingestMediaToCloudOrBacklog = async (opts: {
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    sessionId?: string | null;
    droneId?: string | null;
    session: ServerSession | null;
    createAsset?: boolean;
  }) => {
    const { fileName, mimeType, bytes, sessionId, droneId, session, createAsset = true } = opts;
    const objectPath = `media/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${fileName.replace(/[^\w.\-]+/g, "_")}`;
    const uploaded = await uploadCloudStorageObject(objectPath, bytes, mimeType);
    const capturedAt = new Date().toISOString();

    if (uploaded.ok) {
      if (!createAsset) {
        return { uploaded: true, pending: false, cloudPath: uploaded.gsUri || uploaded.objectPath };
      }
      const asset = await storage.createMediaAsset({
        droneId: droneId || null,
        sessionId: sessionId || null,
        type: mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "photo" : "binary",
        filename: fileName,
        storagePath: uploaded.gsUri || uploaded.objectPath,
        driveFileId: null,
        driveLink: uploaded.gsUri || null,
        mimeType,
        fileSize: bytes.byteLength,
        duration: null,
        latitude: null,
        longitude: null,
        altitude: null,
        heading: null,
        cameraMode: null,
        zoomLevel: null,
        syncStatus: "synced",
        syncError: null,
        capturedAt,
      });
      void syncCloudDocument("media_assets", asset.id, asset, { session }).catch(logCloudErr);
      return { uploaded: true, pending: false, asset, cloudPath: uploaded.gsUri || uploaded.objectPath };
    }

    const localFilePath = await storeMediaLocally(fileName, bytes);
    if (!createAsset) {
      return { uploaded: false, pending: true, localFilePath, error: uploaded.error || "Cloud unavailable" };
    }
    const asset = await queueLocalMedia({ fileName, mimeType, size: bytes.byteLength, localFilePath, sessionId, droneId, session, error: uploaded.error || "Cloud unavailable", capturedAt });
    return { uploaded: false, pending: true, asset, localFilePath };
  };

  /** A media file already stored locally: record it and queue it for the media backlog sync. */
  const queueLocalMedia = async (opts: {
    fileName: string;
    mimeType: string;
    size: number;
    localFilePath: string;
    sessionId?: string | null;
    droneId?: string | null;
    session: ServerSession | null;
    error: string;
    capturedAt?: string;
  }) => {
    const { fileName, mimeType, localFilePath, sessionId, droneId, session } = opts;
    const capturedAt = opts.capturedAt || new Date().toISOString();
    const asset = await storage.createMediaAsset({
      droneId: droneId || null,
      sessionId: sessionId || null,
      type: mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "photo" : "binary",
      filename: fileName,
      storagePath: localFilePath,
      driveFileId: null,
      driveLink: null,
      mimeType,
      fileSize: opts.size,
      duration: null,
      latitude: null,
      longitude: null,
      altitude: null,
      heading: null,
      cameraMode: null,
      zoomLevel: null,
      syncStatus: "pending",
      syncError: opts.error,
      capturedAt,
    });

    await storage.createBacklogItem({
      droneId: droneId || null,
      dataType: "media",
      data: {
        mediaAssetId: asset.id,
        fileName,
        mimeType,
      },
      priority: 2,
      localFilePath,
      fileChecksum: null,
      syncStatus: "pending",
      syncAttempts: 0,
      lastSyncAttempt: null,
      syncError: opts.error,
      recordedAt: capturedAt,
    });
    void syncCloudDocument("media_assets", asset.id, asset, { session }).catch(logCloudErr);
    return asset;
  };

  const syncPendingMediaBacklogOnce = async (session: ServerSession | null) => {
    const pending = await storage.getPendingBacklog();
    const mediaItems = pending.filter((item) => item.dataType === "media" && item.localFilePath);
    const results: Array<{ id: string; synced: boolean; error?: string }> = [];
    for (const item of mediaItems) {
      try {
        const meta = item.data || {};
        const localFilePath = String(item.localFilePath || "");
        if (existsSync(localFilePath) && !isInsideMediaStaging(localFilePath, MEDIA_STAGING_DIR)) {
          await storage.updateBacklogItem(item.id, { syncStatus: "failed", syncError: "Local file is outside the media staging folder" });
          results.push({ id: item.id, synced: false, error: "Local file is outside the media staging folder" });
          continue;
        }
        if (!existsSync(localFilePath)) {
          await storage.updateBacklogItem(item.id, { syncStatus: "failed", syncError: "Local file missing" });
          results.push({ id: item.id, synced: false, error: "Local file missing" });
          continue;
        }
        const bytes = await readFile(localFilePath);
        const fileName = String(meta.fileName || path.basename(localFilePath));
        const mimeType = String(meta.mimeType || "application/octet-stream");
        const objectPath = `media/${new Date().toISOString().slice(0, 10)}/${Date.now()}-${fileName.replace(/[^\w.\-]+/g, "_")}`;
        const uploaded = await uploadCloudStorageObject(objectPath, bytes, mimeType);
        if (!uploaded.ok) {
          await storage.updateBacklogItem(item.id, {
            syncStatus: "pending",
            syncAttempts: (item.syncAttempts || 0) + 1,
            syncError: uploaded.error || "Cloud unavailable",
          });
          results.push({ id: item.id, synced: false, error: uploaded.error || "Cloud unavailable" });
          continue;
        }

        const mediaAssetId = String(meta.mediaAssetId || "");
        if (mediaAssetId) {
          const updated = await storage.updateMediaAsset(mediaAssetId, {
            storagePath: uploaded.gsUri || uploaded.objectPath,
            driveLink: uploaded.gsUri || null,
            syncStatus: "synced",
            syncError: null,
          });
          if (updated) {
            void syncCloudDocument("media_assets", updated.id, updated, { session }).catch(logCloudErr);
          }
        }
        await storage.markBacklogSynced(item.id);
        results.push({ id: item.id, synced: true });
      } catch (error: any) {
        await storage.updateBacklogItem(item.id, {
          syncStatus: "pending",
          syncAttempts: (item.syncAttempts || 0) + 1,
          syncError: error?.message || String(error),
        });
        results.push({ id: item.id, synced: false, error: error?.message || String(error) });
      }
    }
    return results;
  };

  // One pass at a time: the 60 s retry timer and an operator's "sync now"
  // would otherwise read the same pending items and upload each file twice.
  // A call made while a pass runs gets that pass's results.
  let mediaBacklogSyncInFlight: ReturnType<typeof syncPendingMediaBacklogOnce> | null = null;
  const syncPendingMediaBacklog = (session: ServerSession | null = null) => {
    if (!mediaBacklogSyncInFlight) {
      mediaBacklogSyncInFlight = syncPendingMediaBacklogOnce(session).finally(() => {
        mediaBacklogSyncInFlight = null;
      });
    }
    return mediaBacklogSyncInFlight;
  };

  // Background retry for cloud media sync when connectivity returns.
  setInterval(() => {
    void syncPendingMediaBacklog(null).catch(logCloudErr);
  }, 60_000);

  const runMavlinkParamBridge = async (args: string[]) => {
    return await new Promise<any>((resolve) => {
      const py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_params.py"), ...args]);
      let out = "";
      let err = "";
      py.stdout.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr.on("data", (d: Buffer) => (err += d.toString()));
      py.on("close", () => {
        try {
          const parsed = JSON.parse((out || "").trim() || "{}");
          resolve({ ok: Boolean(parsed?.success), data: parsed, error: parsed?.error || err || null });
        } catch {
          resolve({ ok: false, data: null, error: err || "Invalid bridge response" });
        }
      });
    });
  };

  const runMavlinkVehicleControl = async (args: string[]) => {
    // RI-S5b: commands beat one-shot manual control on the same (exclusive) link.
    const linkConn = connectionFromArgs(args);
    const isManualOneShot = args[0] === "manual";
    if (linkConn && !isManualOneShot) {
      const stopped = preemptManualControl(linkConn);
      if (stopped) console.log(`[manual] stopped ${stopped} manual-control process(es) for a ${args[0]} command`);
    }
    return await new Promise<any>((resolve) => {
      let py: ReturnType<typeof spawn>;
      try {
        py = spawn(PYTHON_EXEC, [path.join(SCRIPTS_DIR, "mavlink_vehicle_control.py"), ...args]);
        if (linkConn && isManualOneShot) trackManualOneShot(linkConn, py);
      } catch (spawnErr: any) {
        resolve({ ok: false, data: null, error: spawnErr?.message || `Failed to launch ${PYTHON_EXEC}` });
        return;
      }
      let out = "";
      let err = "";
      let settled = false;
      const finish = (result: any) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      // Critical: capture spawn errors (ENOENT, EPERM, …) so they never become
      // unhandled 'error' events that would crash the entire server process.
      py.on("error", (spawnErr: any) => {
        finish({ ok: false, data: null, error: spawnErr?.message || `Failed to launch ${PYTHON_EXEC}` });
      });
      py.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      py.stderr?.on("data", (d: Buffer) => (err += d.toString()));
      py.on("close", () => {
        try {
          const parsed = JSON.parse((out || "").trim() || "{}");
          finish({ ok: Boolean(parsed?.success), data: parsed, error: parsed?.error || err || null });
        } catch {
          finish({ ok: false, data: null, error: err || "Invalid bridge response" });
        }
      });
    });
  };

  // The vehicle adapter's commands go through runMavlinkVehicleControl, so they
  // stop one-shot manual control on the same link first (RI-S5b).
  setVehicleAdapter(new BridgeVehicleAdapter({ pythonExec: PYTHON_EXEC, scriptsDir: SCRIPTS_DIR, runVehicleControl: runMavlinkVehicleControl }));

  // Short helper commands (servo, audio device lists, text-to-speech). Each is
  // stopped after EXEC_COMMAND_TIMEOUT_MS so a hung program cannot hold its
  // request, and keeps at most EXEC_COMMAND_OUTPUT_LIMIT characters per stream.
  const EXEC_COMMAND_TIMEOUT_MS = 120_000;
  const EXEC_COMMAND_OUTPUT_LIMIT = 1_000_000;
  const execCommand = async (
    command: string,
    args: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> => {
    return await new Promise((resolve) => {
      const proc = options ? spawn(command, args, options) : spawn(command, args);
      let stdout = "";
      let stderr = "";
      const keep = (buf: string, data: Buffer) =>
        buf.length >= EXEC_COMMAND_OUTPUT_LIMIT ? buf : (buf + data.toString()).slice(0, EXEC_COMMAND_OUTPUT_LIMIT);
      const timer = setTimeout(() => {
        stderr = `${stderr}\n${command} did not finish within ${EXEC_COMMAND_TIMEOUT_MS / 1000} s`.trim();
        proc.kill("SIGKILL");
      }, EXEC_COMMAND_TIMEOUT_MS);

      proc.stdout.on("data", (data: Buffer) => {
        stdout = keep(stdout, data);
      });
      proc.stderr.on("data", (data: Buffer) => {
        stderr = keep(stderr, data);
      });

      proc.on("error", () => {
        clearTimeout(timer);
        resolve({ ok: false, stdout, stderr, code: null });
      });

      proc.on("close", (code: number | null) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout, stderr, code });
      });
    });
  };

  const isRaspberryPiRuntime = () =>
    process.env.DEVICE_ROLE === "ONBOARD" || existsSync("/sys/firmware/devicetree/base/model");
  registerCommandRoutes(app, routeDeps);

  const executeUnifiedCommand = async (opts: {
    type: string;
    payload: Record<string, unknown>;
    connectionString: string;
  }): Promise<CommandExecutionResult> => {
    const type = String(opts.type || "").toLowerCase();
    const payload = opts.payload || {};
    const connectionString = String(opts.connectionString || "").trim();

    if (type === "gripper_open" || type === "gripper_close") {
      if (!isRaspberryPiRuntime()) {
        return {
          ok: false,
          acknowledged: false,
          error: "Gripper hardware command disabled when not running on onboard hardware",
        };
      }
      const action = type === "gripper_open" ? "open" : "close";
      const args = [path.join(SCRIPTS_DIR, "servo_control.py"), action, "--json"];
      const run = await execCommand(PYTHON_EXEC, args);
      if (!run.ok) {
        return {
          ok: false,
          acknowledged: false,
          error: run.stderr || run.stdout || "Servo command failed",
        };
      }
      try {
        const parsed = JSON.parse((run.stdout || "").trim() || "{}");
        if (parsed?.success) {
          return { ok: true, acknowledged: true, result: parsed };
        }
        return { ok: false, acknowledged: false, error: parsed?.error || "Servo command failed", result: parsed };
      } catch {
        return { ok: false, acknowledged: false, error: "Invalid servo response" };
      }
    }

    if (!connectionString) {
      return { ok: false, acknowledged: false, error: "connectionString is required" };
    }

    if (type === "backtrace") {
      const download = await runMissionDownloadBridge(connectionString);
      if (!download.ok) {
        return {
          ok: false,
          acknowledged: false,
          error: download.error || "Backtrace failed: could not read mission from flight controller",
        };
      }

      const fcWaypoints = Array.isArray(download.data?.waypoints) ? download.data.waypoints : [];
      const reversed = buildBacktraceMission(fcWaypoints);
      if (reversed.length < 2) {
        return {
          ok: false,
          acknowledged: false,
          error: "Backtrace requires at least 2 positioned navigation waypoints on the flight controller mission",
        };
      }

      const upload = await runMissionUploadBridge(connectionString, reversed);
      if (!upload.ok) {
        return {
          ok: false,
          acknowledged: false,
          error: upload.error || "Backtrace failed: could not upload reversed mission",
        };
      }

      const modeSet = await vehicleCommandVia(connectionString, { action: "set_mode", mode: "AUTO" }, 10);
      if (!modeSet.ok || !(modeSet.data?.ack === 0 || modeSet.data?.ack === 5)) {
        return {
          ok: false,
          acknowledged: false,
          error: modeSet.error || modeSet.data?.error || "Backtrace uploaded but AUTO mode start was not acknowledged",
          result: modeSet.data,
        };
      }

      return {
        ok: true,
        acknowledged: true,
        result: {
          ack: modeSet.data?.ack,
          downloadedItems: fcWaypoints.length,
          uploadedItems: reversed.length,
        },
      };
    }

    // Terminal "param show NAME" / "param set NAME VALUE" (TERM-PRESETS), through
    // the same bridge as the parameter panel (scripts/mavlink_params.py).
    if (type === "param_show" || type === "param_set") {
      const name = String(payload.name || "").trim().toUpperCase();
      if (!PARAM_NAME_RE.test(name)) {
        return { ok: false, acknowledged: false, error: "parameter name must be 1-16 characters A-Z, 0-9 or _" };
      }
      if (type === "param_show") {
        const read = await getParamVia(connectionString, name, 8);
        if (!read.ok) return { ok: false, acknowledged: false, error: read.error || `Could not read ${name}` };
        const value = Number(read.data?.value);
        if (!Number.isFinite(value)) return { ok: false, acknowledged: false, error: `Invalid value for ${name} from the vehicle` };
        return { ok: true, acknowledged: true, result: { name, value } };
      }
      const value = Number(payload.value);
      if (typeof payload.value !== "number" || !Number.isFinite(value)) {
        return { ok: false, acknowledged: false, error: "param set needs a numeric value" };
      }
      // Never write a parameter on an armed vehicle from the terminal: only on an
      // autopilot heartbeat that says disarmed (as the setup panels require).
      const disarmed = await requireDisarmedVia(connectionString, 4);
      if (!disarmed.ok) {
        return {
          ok: false,
          acknowledged: false,
          error: disarmed.error || disarmed.data?.error || "Could not confirm the vehicle is disarmed",
          result: { name, refused: "not_disarmed", armed: disarmed.data?.armed ?? null },
        };
      }
      const write = await setParamVia(connectionString, name, value, 8);
      if (!write.ok) return { ok: false, acknowledged: false, error: write.error || `Failed to set ${name}` };
      // Readback: the PARAM_VALUE the vehicle sends back after the write.
      const readback = Number(write.data?.value);
      if (!paramReadbackMatches(value, readback)) {
        return {
          ok: false,
          acknowledged: false,
          error: Number.isFinite(readback)
            ? `${name} reads back as ${readback}, not ${value}: the vehicle rounded or refused the value`
            : `No valid readback for ${name}`,
          result: { name, requested: value, value: Number.isFinite(readback) ? readback : null },
        };
      }
      return { ok: true, acknowledged: true, result: { name, requested: value, value: readback } };
    }

    if (type === "ekf_source_set") {
      const { setEkfSourceSet } = await import("./routes/gpsDenied");
      const r = await setEkfSourceSet(connectionString, Number(payload.set));
      return r.ok
        ? { ok: true, acknowledged: true, result: { set: Number(payload.set) } }
        : { ok: false, acknowledged: false, error: r.error || "EKF source set change failed" };
    }

    // COV7-MSTART/MSTOP/AUTO-RTL: the same meaning for every caller (dispatch, mission
    // runs, automation recipes). rtl/land/mission_stop used to be accepted only by
    // /api/commands/dispatch, so mission runs and recipes sent nothing.
    if (type === "rtl" || type === "land" || type === "mission_stop") {
      return executeUnifiedCommand({ type: "set_mode", payload: { mode: type === "rtl" ? "RTL" : "LAND" }, connectionString });
    }

    const mavAction =
      type === "mission_start"
        ? "mission_start"
        : type === "set_mode"
        ? "set_mode"
        : type === "arm"
          ? "arm"
          : type === "disarm"
            ? "disarm"
            : type === "reboot"
              ? "reboot"
              : type === "takeoff"
                ? "takeoff"
                : type === "gimbal"
                  ? "gimbal"
                  : null;
    if (!mavAction) {
      return {
        ok: false,
        acknowledged: false,
        error: `Unsupported command type: ${type}`,
      };
    }

    let command: VehicleAction;
    if (mavAction === "set_mode") {
      const mode = String(payload.mode || "").trim().toUpperCase();
      if (!mode) {
        return { ok: false, acknowledged: false, error: "mode is required for set_mode" };
      }
      command = { action: "set_mode", mode };
    } else if (mavAction === "takeoff") {
      const altitude = Number(payload.altitude ?? payload.targetAltitude ?? 20);
      const altitudeProblem = takeoffAltitudeError(payload.altitude ?? payload.targetAltitude ?? 20);
      if (altitudeProblem) {
        return { ok: false, acknowledged: false, error: altitudeProblem };
      }
      command = { action: "takeoff", altitude };
    } else if (mavAction === "gimbal") {
      const pitch = Number(payload.pitch ?? -45);
      const yaw = Number(payload.yaw ?? 0);
      command = { action: "gimbal", pitch: Number.isFinite(pitch) ? pitch : -45, yaw: Number.isFinite(yaw) ? yaw : 0 };
    } else if (mavAction === "mission_start") {
      command = { action: "mission_start" };
    } else {
      command = { action: mavAction };
    }

    // Through the vehicle adapter (server/hal); for the bridge adapter that is
    // runMavlinkVehicleControl, so manual control on the link is stopped first.
    const result = await vehicleCommandVia(connectionString, command, 10);
    if (!result.ok) {
      return { ok: false, acknowledged: false, error: result.error || "Vehicle command failed", result: result.data };
    }

    // Only MAV_RESULT_ACCEPTED (0) / IN_PROGRESS (5) count; DENIED, FAILED,
    // TEMPORARILY_REJECTED etc. are refusals, not acknowledgements (AUD-SAF-002).
    const ack = result.data?.ack;
    const acknowledged = ack === 0 || ack === 5;
    if (!acknowledged) {
      return {
        ok: false,
        acknowledged: false,
        error: ack == null ? "Vehicle did not provide ACK" : `Vehicle rejected command (${result.data?.ackName || `MAV_RESULT ${ack}`})`,
        result: result.data,
      };
    }
    return { ok: true, acknowledged: true, result: result.data };
  };

  // Mission transfer for automation runs and backtrace, through the vehicle adapter (server/hal).
  const runMissionUploadBridge = async (connectionString: string, waypoints: any[]): Promise<{ ok: boolean; data?: any; error?: string }> => {
    const r = await getVehicleAdapter({ connectionString }).uploadMission(connectionString, waypoints, { timeoutS: 14 });
    if (r.ok) return { ok: true, data: r.data };
    return { ok: false, error: r.error || (r.reason === "invalid-response" ? "Invalid mission bridge response" : "Mission upload failed") };
  };

  const runMissionDownloadBridge = async (connectionString: string): Promise<{ ok: boolean; data?: any; error?: string }> => {
    const r = await getVehicleAdapter({ connectionString }).downloadMission(connectionString, { timeoutS: 14 });
    if (r.ok) return { ok: true, data: r.data };
    return { ok: false, error: r.error || (r.reason === "invalid-response" ? "Invalid mission bridge response" : "Mission download failed") };
  };
  registerMissionRoutes(app, routeDeps);

  const audioBridgeSessions = new Map<string, AudioBridgeSession>();

  const resolveAudioDevices = async (): Promise<string[]> => {
    const platform = os.platform();

    if (platform === "linux") {
      const result = await execCommand("aplay", ["-l"]);
      if (result.ok) {
        const parsed = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.startsWith("card "))
          .map((line) => line.replace(/,\s*device\s*/i, " / device "));
        if (parsed.length > 0) return parsed;
      }
    }

    if (platform === "darwin") {
      const result = await execCommand("system_profiler", ["SPAudioDataType"]);
      if (result.ok) {
        const parsed = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.endsWith(":") && !line.startsWith("Audio:"))
          .map((line) => line.replace(/:$/, ""))
          .filter((line) => line.length > 0 && !line.startsWith("Devices"));
        if (parsed.length > 0) return Array.from(new Set(parsed));
      }
    }

    if (platform === "win32") {
      const result = await execCommand("powershell", [
        "-NoProfile",
        "-Command",
        "(Get-CimInstance Win32_SoundDevice | Select-Object -ExpandProperty Name)",
      ]);
      if (result.ok) {
        const parsed = result.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        if (parsed.length > 0) return parsed;
      }
    }

    return ["System Default Audio", "USB Audio (fallback)"];
  };

  const runLocalTts = async (
    text: string,
    rate: number,
    voiceType: string,
  ): Promise<{ played: boolean; engine: string }> => {
    // See server/services/ttsCommand.ts for why the text is passed this way.
    for (const inv of ttsInvocations(os.platform(), text, rate, voiceType)) {
      const res = await execCommand(inv.command, inv.args, inv.env ? { env: { ...process.env, ...inv.env } } : undefined);
      if (res.ok) return { played: true, engine: inv.engine };
    }
    return { played: false, engine: "simulated" };
  };

  // Health check endpoint for Electron app startup detection (intentionally unauthenticated)
  registerDebugRoutes(app);

  app.use("/api", (req, res, next) => {
    const started = Date.now();
    res.on("finish", () => {
      const durationMs = Date.now() - started;
      const method = String(req.method || "GET").toUpperCase();
      const routePath = String(req.path || "");
      if (routePath.startsWith("/debug")) return;

      if (res.statusCode >= 500) {
        lastApiError = { at: new Date().toISOString(), method, path: routePath, status: res.statusCode };
        pushDebugEvent("error", "api.runtime", "API request failed", {
          method,
          path: routePath,
          status: res.statusCode,
          durationMs,
        });
        return;
      }
      if (res.statusCode >= 400) {
        pushDebugEvent("warn", "api.runtime", "API request returned client error", {
          method,
          path: routePath,
          status: res.statusCode,
          durationMs,
        });
        return;
      }
      if (durationMs >= 1500) {
        lastSlowApi = { at: new Date().toISOString(), method, path: routePath, durationMs };
        pushDebugEvent("warn", "api.runtime", "API request was slow", {
          method,
          path: routePath,
          status: res.statusCode,
          durationMs,
        });
      }
    });
    next();
  });

  // Server-side access control: protect control/data endpoints from anonymous calls.
  app.use("/api/audio", requireAuth, requirePermissionForWrites("broadcast_audio"));
  app.use("/api/mavlink", requirePermission("flight_control"));
  app.use("/api/debug", requirePermission("system_settings"));
  app.use("/api/messages", requireAuth);
  app.use("/api/chat-users", requireAuth);
  app.use("/api/operator", requireAuth);
  app.use("/api/automation", requirePermission("automation_scripts"));
  app.use("/api/terminal-commands", requirePermission("run_terminal"));
  app.use("/api/settings", requirePermission("system_settings"));
  app.use("/api/missions", requirePermission("mission_planning"));
  app.use("/api/waypoints", requirePermission("mission_planning"));
  app.use("/api/flight-sessions", requirePermission("access_flight_recorder"));
  app.use("/api/drones", requirePermission("view_map"));
  app.use("/api/drones", requirePermissionForWrites("system_settings"));
  app.use("/api/airspace", requirePermission("view_map"));
  app.use("/api/airspace", requirePermissionForWrites("manage_geofences"));
  app.use("/api/mapping", requirePermission("view_map"));
  app.use("/api/geocode", requirePermission("view_map"));
  app.use("/api/reverse-geocode", requirePermission("view_map"));
  app.use("/api/plugins", requirePermission("system_settings"));
  app.use("/api/backup", requirePermission("system_settings"));
  app.use("/api/drive", requirePermission("system_settings"));
  app.use("/api/google", (req: any, res: any, next: any) => {
    if (String(req.path || "") === "/callback") return next();
    return requirePermission("system_settings")(req, res, next);
  });
  app.use("/api/connections", requirePermission("system_settings"));
  app.use("/api/integrations", requirePermission("system_settings"));
  app.use("/api/cloud/config", (req, res, next) => {
    // /api/cloud/config/public exposes only client-safe Firebase Web SDK values
    // (apiKey/appId/etc.) and must be reachable from unauthenticated bootstraps.
    if (req.path === "/public" || req.path === "/public/") return next();
    const isWrite = req.method !== "GET" && req.method !== "HEAD";
    return requirePermission(isWrite ? "user_management" : "system_settings")(req, res, next);
  });
  app.use("/api/cloud/status", requirePermission("system_settings"));
  app.use("/api/cloud/test", requirePermission("system_settings"));
  app.use("/api/cloud/media", requirePermission("camera_control"));
  app.use("/api/cloud/awareness", requirePermission("view_map"));
  app.use("/api/cloud/telemetry/live", requirePermission("view_telemetry"));
  app.use("/api/cloud/sync-all", requirePermission("system_settings"));
  app.use("/api/cloud/admin-dashboard", requirePermission("system_settings"));
  app.use("/api/backlog", requirePermission("view_telemetry"));
  app.use("/api/commands", requireAuth);
  app.use("/api/servo", requirePermission("flight_control"));
  app.use("/api/stabilization", requirePermission("flight_control"));
  app.use("/api/camera-settings", requirePermission("camera_control"));
  app.use("/api/media", requirePermission("camera_control"));
  app.use("/api/flight-logs", requirePermission("access_flight_recorder"));
  app.use("/api/telemetry", requirePermission("view_telemetry"));
  app.use("/api/bme688", requirePermission("view_telemetry"));
  app.use("/api/motor-telemetry", requirePermission("view_telemetry"));
  app.use("/api/sensor-data", requirePermission("view_telemetry"));
  app.use("/api/firmware", requireAuth, requirePermission("system_settings"));
  app.use("/api/runtime-config", requireAuth);
  registerAudioRoutes(app, routeDeps);
  registerMappingRoutes(app, routeDeps);
  registerMavlinkControlRoutes(app, routeDeps);
  registerMavlinkConfigRoutes(app, routeDeps);
  registerMavlinkMissionRoutes(app, routeDeps);
  registerStabilizationRoutes(app, routeDeps);
  registerGpsDeniedRoutes(app, routeDeps);
  registerDroneRoutes(app, routeDeps);
  registerGeofenceRoutes(app, routeDeps);
  registerFollowRoutes(app, routeDeps);
  registerMotorAutoLandRoutes(app, routeDeps);
  registerAutomationRoutes(app, routeDeps);
  registerTerminalCommandRoutes(app, routeDeps);
  registerMavlinkLinkRoutes(app, routeDeps);
  registerFirmwareRoutes(app, routeDeps);
  registerPluginRoutes(app, routeDeps);
  registerAppConfigRoutes(app, routeDeps);
  registerOperatorRoutes(app, routeDeps);
  registerAuthRoutes(app, routeDeps);
  registerAdminRoutes(app, routeDeps);
  registerTelemetryDataRoutes(app, routeDeps);
  registerCameraSettingsRoutes(app, routeDeps);
  registerAirspaceRoutes(app, routeDeps);
  registerLostLinkRoutes(app, routeDeps);
  registerLinkShareRoutes(app, routeDeps);
  registerMavlinkSigningRoutes(app, routeDeps);
  {
    const note = signingStoreStartupNote();
    if (note) console.warn(note);
  }
  registerGoogleRoutes(app, routeDeps);
  registerMediaRoutes(app, routeDeps);
  registerBacklogRoutes(app, routeDeps);
  registerDebugEventRoutes(app, routeDeps);
  registerFlightSessionRoutes(app, routeDeps);
  registerOperationsRoutes(app, routeDeps);
  registerServoRoutes(app, routeDeps);
  registerRemoteLinkRoutes(app, routeDeps, httpServer);

  // Headless start: MOUSE_LINK_SHARE="/dev/ttyACM0:115200,..." shares exclusive links (RI-S5b)
  // before any stream opens them.
  startLinkSharesFromEnv();

  // Headless start: MOUSE_TELEMETRY_STREAMS="droneId=connection;..."
  for (const entry of parseTelemetryStreamsEnv(process.env.MOUSE_TELEMETRY_STREAMS)) {
    void storage
      .getDrone(entry.droneId)
      .then((drone) => {
        if (!drone) {
          console.warn(`[telemetry] MOUSE_TELEMETRY_STREAMS: drone ${entry.droneId} not found`);
          return;
        }
        startTelemetryStream({ ...entry, commandConnectionString: (drone as any).connectionString, broadcast });
        console.log(`[telemetry] stream started for drone ${entry.droneId}`);
      })
      .catch((err: any) => console.warn(`[telemetry] MOUSE_TELEMETRY_STREAMS ${entry.droneId}: ${err?.message || err}`));
  }

  let cleanedUp: Promise<void> | null = null;
  const cleanup = () => {
    if (cleanedUp) return cleanedUp;
    stopAllMissionRunProgressMonitors();
    stopAllTelemetryStreams();
    clearAllMotorAutoLand();
    stopAllLinkShares();
    stopAllFollow();
    // SHUTDOWN-1: these run with stdio "ignore" and would otherwise keep their
    // serial/UDP ports after the server is gone.
    for (const key of ["serialPassthrough", "rtkNtrip", "gpsInject"] as const) {
      const child = runtimeProcs[key];
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }
    cleanedUp = persistRuntimeState();
    return cleanedUp;
  };
  httpServer.once("close", () => void cleanup());
  onShutdown("routes", async () => {
    for (const info of Array.from(clients.values())) {
      try {
        info.ws.close(1001, "Server shutting down");
      } catch {}
    }
    await cleanup();
  });

  return httpServer;
}
