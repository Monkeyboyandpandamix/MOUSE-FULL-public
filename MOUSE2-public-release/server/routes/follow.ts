// AI target following: start / stop / select / status. See server/services/followService.ts.
import type { Express } from "express";
import { storage } from "../storage";
import type { ServerSession } from "../sessionStore";
import { rateLimitMiddleware } from "../rateLimit";
import { followActuationAllowed } from "../actuationInterlock";
import { normalizeGeofenceZones } from "../services/geofenceEnforcer";
import { checkStreamLink, TelemetryStreamError } from "../services/telemetryStream";
import {
  FollowError,
  checkFollowRequest,
  companionRequest,
  followSessionFor,
  followStartSchema,
  listFollowSessions,
  selectGroundTarget,
  setPx4OffboardLossHold,
  startCompanionFollow,
  startGroundFollow,
  stopGroundFollow,
} from "../services/followService";
import { COMMAND_LEASE_TTL_MS, acquireCommandLease, getCommandLease } from "./shared";
import type { RouteDeps } from "./deps";

export function registerFollowRoutes(app: Express, deps: RouteDeps): void {
  const leaseConflict = (connectionString: string, session: ServerSession) => {
    if (!connectionString) return null;
    const lease = getCommandLease(connectionString);
    if (lease && lease.userId !== session.userId) {
      return {
        success: false,
        error: `Drone controlled by ${lease.userName || lease.userId}. Command lease expires in ${Math.ceil(
          (COMMAND_LEASE_TTL_MS - (Date.now() - lease.acquiredAt)) / 1000,
        )}s.`,
        lease: { heldBy: lease.userName || lease.userId },
      };
    }
    return null;
  };

  const fail = (res: any, err: any, fallback: string) => {
    if (err instanceof FollowError) return res.status(err.status).json({ success: false, error: err.message });
    if (err instanceof TelemetryStreamError) return res.status(400).json({ success: false, error: err.message });
    return res.status(500).json({ success: false, error: err?.message || fallback });
  };

  app.get("/api/follow/status", (_req, res) => {
    res.json({ success: true, sessions: listFollowSessions() });
  });

  app.post("/api/follow/start", rateLimitMiddleware, async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const parsed = followStartSchema.safeParse(req.body || {});
      if (!parsed.success) return res.status(400).json({ success: false, error: parsed.error.message });
      const body = parsed.data;
      const conn = checkFollowRequest(body);

      const interlock = followActuationAllowed(body.mode, conn);
      if (!interlock.allowed) {
        deps.pushDebugEvent("warn", "follow.start", "AI follow refused by interlock", { mode: body.mode });
        return res.status(403).json({ success: false, interlocked: true, error: interlock.reason });
      }

      // Geofence of the drone record goes to the follow program, which never
      // sends a setpoint outside it. A drone that was named must exist.
      let fence: unknown[] | null = null;
      if (body.droneId) {
        const drone: any = await storage.getDrone(body.droneId);
        if (!drone) return res.status(404).json({ success: false, error: "Drone not found" });
        if (drone.geofenceEnabled !== false) fence = normalizeGeofenceZones(drone.geofenceData);
        // ground mode holds the link open: it must not be the drone's exclusive command link
        if (body.mode === "ground") checkStreamLink(conn, drone.connectionString);
      }

      const leaseKey = body.mode === "ground" ? conn : String(body.connectionString || "").trim();
      const conflict = leaseConflict(leaseKey, session);
      if (conflict) return res.status(409).json(conflict);

      const user = { userId: session.userId, name: session.name };
      const status =
        body.mode === "ground"
          ? startGroundFollow({ req: body, connectionString: conn, fence, user, broadcast: deps.broadcast })
          : await startCompanionFollow({ req: body, fence, user, broadcast: deps.broadcast });
      if (leaseKey) acquireCommandLease(leaseKey, session.userId, session.name || session.userId);
      deps.pushDebugEvent("info", "follow.start", "AI follow started", {
        mode: body.mode,
        userId: session.userId,
        targetClass: body.target.class,
        standoffM: body.standoffM,
        leash: body.leash,
      });
      res.json({ success: true, session: status });
    } catch (err: any) {
      fail(res, err, "Failed to start follow");
    }
  });

  // Stopping is always allowed to anyone with flight_control, lease or not:
  // it only makes the vehicle hold position.
  app.post("/api/follow/stop", async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const mode = req.body?.mode === "companion" ? "companion" : "ground";
      if (mode === "companion") {
        const r = await companionRequest("POST", "/stop");
        return res.status(r.status === 200 ? 200 : 502).json({ success: r.status === 200, result: r.json });
      }
      const conn = String(req.body?.connectionString || "").trim();
      if (!conn) return res.status(400).json({ success: false, error: "connectionString is required" });
      const stopped = stopGroundFollow(conn, "operator");
      deps.pushDebugEvent("info", "follow.stop", "AI follow stop requested", { userId: session.userId, stopped });
      res.json({ success: true, stopped });
    } catch (err: any) {
      fail(res, err, "Failed to stop follow");
    }
  });

  // PX4 refused follow because of COM_OBL_RC_ACT: the operator's one click sets
  // it to Hold (owner decision 2026-12-08). system_settings (a parameter write,
  // middleware.ts) and the command lease (commandLease.ts); disarmed only, read back.
  app.post("/api/follow/px4-offboard-loss-hold", rateLimitMiddleware, async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const conn = String(req.body?.connectionString || "").trim();
      if (!conn) return res.status(400).json({ success: false, error: "connectionString is required" });
      const r = await setPx4OffboardLossHold(conn);
      deps.pushDebugEvent(r.success ? "warn" : "error", "follow.px4_offboard_loss", r.success ? "COM_OBL_RC_ACT set to Hold (5)" : "COM_OBL_RC_ACT not changed", {
        userId: session.userId,
        previous: r.previous ?? null,
        value: r.value ?? null,
        error: r.error ?? null,
      });
      res.status(r.success ? 200 : 409).json(r);
    } catch (err: any) {
      fail(res, err, "Failed to set COM_OBL_RC_ACT");
    }
  });

  app.post("/api/follow/select", rateLimitMiddleware, async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ success: false, error: "Authentication required" });
      const sel: { trackId?: number; x?: number; y?: number } = {};
      if (req.body?.trackId !== undefined) {
        const id = Number(req.body.trackId);
        if (!Number.isInteger(id) || id < 1 || id > 1e9) return res.status(400).json({ success: false, error: "invalid trackId" });
        sel.trackId = id;
      } else {
        const x = Number(req.body?.x);
        const y = Number(req.body?.y);
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return res.status(400).json({ success: false, error: "x and y must be 0..1" });
        sel.x = x;
        sel.y = y;
      }
      if (req.body?.mode === "companion") {
        const r = await companionRequest("POST", "/select", sel);
        return res.status(r.status === 200 ? 200 : r.status === 409 ? 409 : 502).json({ success: r.status === 200, result: r.json });
      }
      const conn = String(req.body?.connectionString || "").trim();
      const conflict = leaseConflict(conn, session);
      if (conflict) return res.status(409).json(conflict);
      if (!conn || !followSessionFor(conn)?.running) return res.status(409).json({ success: false, error: "not following on this link" });
      res.json({ success: selectGroundTarget(conn, sel) });
    } catch (err: any) {
      fail(res, err, "Failed to select target");
    }
  });
}
